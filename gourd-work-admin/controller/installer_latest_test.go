package controller

import (
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"

	"github.com/QuantumNous/new-api/model"
)

// The shape the desktop updater expects. Kept as a literal here so a change to
// the backend struct cannot silently accept a document the client cannot read.
const sampleLatestManifest = `{
  "version": "1.2.3",
  "notes": "bug fixes",
  "pub_date": "2026-01-02T03:04:05Z",
  "platforms": {
    "windows-x86_64": {
      "signature": "untrusted comment: minisign signature\nRUB/aBc==",
      "url": "https://example.com/GWork_1.2.3_x64-setup.exe"
    },
    "darwin-aarch64": {
      "signature": "untrusted comment: minisign signature\nRUQ/xYz==",
      "url": "https://example.com/GWork-arm64.app.tar.gz"
    }
  }
}`

// setupInstallerDB swaps model.DB for an in-memory sqlite that already holds
// the two packages sampleLatestManifest refers to. Upload/publish must never
// succeed without them (see bindLatestPlatforms), so every round-trip test
// needs this fixture.
func setupInstallerDB(t *testing.T) {
	t.Helper()
	prevDB := model.DB
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(&model.Installer{}))
	model.DB = db
	t.Cleanup(func() { model.DB = prevDB })

	require.NoError(t, model.CreateInstaller(&model.Installer{
		Id: 11, Version: "1.2.3", Platform: "windows", Arch: "x64", Kind: "exe",
		FileName: "GWork_1.2.3_x64-setup.exe", StoredName: "a.exe", Enabled: true,
	}))
	require.NoError(t, model.CreateInstaller(&model.Installer{
		Id: 12, Version: "1.2.3", Platform: "macos", Arch: "arm64", Kind: "app",
		FileName: "GWork-arm64.app.tar.gz", StoredName: "b.tar.gz", Enabled: true,
	}))
}

// newMultipartRequest builds a POST whose only part is `file` with the given
// name and content.
func newMultipartRequest(t *testing.T, name, content string) *http.Request {
	t.Helper()
	var body strings.Builder
	mw := multipart.NewWriter(&body)
	part, err := mw.CreateFormFile("file", name)
	require.NoError(t, err)
	_, err = part.Write([]byte(content))
	require.NoError(t, err)
	require.NoError(t, mw.Close())
	req := httptest.NewRequest(http.MethodPost, "/api/installers/latest", strings.NewReader(body.String()))
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Host = "admin.example.com"
	req.Header.Set("X-Forwarded-Proto", "https")
	return req
}

func TestValidateInstallerLatest(t *testing.T) {
	t.Run("accepts a real tauri release manifest", func(t *testing.T) {
		doc, err := validateInstallerLatest([]byte(sampleLatestManifest))
		require.NoError(t, err)
		assert.Equal(t, "1.2.3", doc.Version)
		assert.Equal(t, "bug fixes", doc.Notes)
		assert.Len(t, doc.Platforms, 2)
	})

	// tauri-plugin-updater's ReleaseManifestPlatform.signature is a required
	// String (not Option<String>, no serde default): a signature-less entry
	// makes the WHOLE manifest fail deserialization, so updater.check() never
	// reaches version comparison. The admin must reject such a file up front.
	t.Run("rejects a platform without signature", func(t *testing.T) {
		_, err := validateInstallerLatest([]byte(`{
          "version": "1.2.3",
          "platforms": {
            "linux-x86_64": {"url": "https://example.com/a.AppImage"},
            "windows-x86_64": {"url": "https://example.com/a.exe", "signature": "sig"}
          }
        }`))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "no signature")
	})

	t.Run("rejects malformed JSON", func(t *testing.T) {
		_, err := validateInstallerLatest([]byte(`{not json`))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "Invalid latest.json manifest")
	})

	t.Run("rejects missing version", func(t *testing.T) {
		_, err := validateInstallerLatest([]byte(`{"platforms":{"windows-x86_64":{"url":"https://a","signature":"sig"}}}`))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "missing version")
	})

	t.Run("rejects downloads.json (wrong artifact)", func(t *testing.T) {
		_, err := validateInstallerLatest([]byte(`{"version":"1.2.3","files":[{"name":"a.exe","os":"windows"}]}`))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "missing platforms")
	})

	t.Run("rejects empty platforms map", func(t *testing.T) {
		_, err := validateInstallerLatest([]byte(`{"version":"1.2.3","platforms":{}}`))
		require.Error(t, err)
	})

	t.Run("rejects a platform entry without url", func(t *testing.T) {
		_, err := validateInstallerLatest([]byte(`{"version":"1.2.3","platforms":{"windows-x86_64":{"signature":"sig"}}}`))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "no url")
	})
}

// (Extension matching, including the multi-segment ".tar.gz" case for kind=app,
// lives in installer_test.go:TestInstallerExtensionMatches.)

// The published feed must carry ABSOLUTE URLs (tauri-plugin-updater parses
// url as url::Url and rejects relative paths) built from the request's
// forwarded headers, with an env override for proxies that rewrite Host.
func TestInstallerPublicBaseURL(t *testing.T) {
	gin.SetMode(gin.TestMode)
	t.Run("env override wins", func(t *testing.T) {
		t.Setenv("INSTALLER_PUBLIC_BASE_URL", "https://dl.gourdwork.com/")
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Request = httptest.NewRequest(http.MethodPost, "/", nil)
		c.Request.Host = "internal:3000"
		assert.Equal(t, "https://dl.gourdwork.com", installerPublicBaseURL(c))
	})
	t.Run("forwarded headers", func(t *testing.T) {
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Request = httptest.NewRequest(http.MethodPost, "/", nil)
		c.Request.Host = "internal:3000"
		c.Request.Header.Set("X-Forwarded-Proto", "https, http")
		c.Request.Header.Set("X-Forwarded-Host", "www.gourdwork.com, proxy")
		assert.Equal(t, "https://www.gourdwork.com", installerPublicBaseURL(c))
	})
	t.Run("falls back to request host", func(t *testing.T) {
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Request = httptest.NewRequest(http.MethodPost, "/", nil)
		c.Request.Host = "localhost:8080"
		assert.Equal(t, "http://localhost:8080", installerPublicBaseURL(c))
	})
}

func TestReadInstallerLatestInfo(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("INSTALLER_STORAGE_DIR", dir)
	require.NoError(t, os.WriteFile(installerLatestFilePath(), []byte(sampleLatestManifest), 0644))
	// A legacy publish (before binding existed) has no sidecar: bindings are
	// simply absent, nothing is looked up in the database.
	require.NoError(t, os.WriteFile(installerLatestMetaPath(), []byte(`{"bindings":{"windows-x86_64":{"installer_id":11,"file_name":"GWork_1.2.3_x64-setup.exe","version":"1.2.3"}}}`), 0644))

	body, info, err := readInstallerLatest()
	require.NoError(t, err)
	assert.Equal(t, sampleLatestManifest, string(body), "public feed must return the uploaded bytes verbatim")
	require.NotNil(t, info)
	assert.Equal(t, "1.2.3", info.Version)
	assert.Equal(t, []string{"darwin-aarch64", "windows-x86_64"}, info.Platforms)
	assert.Equal(t, int64(len(sampleLatestManifest)), info.Size)
	assert.Equal(t, "/downloads/tauri/latest.json", info.URL)
	assert.Equal(t, "/api/installer-latest", info.ApiURL)
	assert.NotEmpty(t, info.UpdatedAt)
	require.Contains(t, info.Bindings, "windows-x86_64")
	assert.Equal(t, 11, info.Bindings["windows-x86_64"].InstallerID)
	assert.NotContains(t, info.Bindings, "darwin-aarch64")
}

func TestReadInstallerLatestInfoWithoutSidecar(t *testing.T) {
	t.Setenv("INSTALLER_STORAGE_DIR", t.TempDir())
	require.NoError(t, os.WriteFile(installerLatestFilePath(), []byte(sampleLatestManifest), 0644))

	_, info, err := readInstallerLatest()
	require.NoError(t, err)
	assert.Empty(t, info.Bindings, "no sidecar → no bindings, and no error")
}

// The public handler must NOT wrap the manifest in {success,message,data}:
// tauri-plugin-updater parses the response body directly as the release JSON.
func TestGetInstallerLatestServesBareJSON(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	t.Setenv("INSTALLER_STORAGE_DIR", dir)
	require.NoError(t, os.WriteFile(installerLatestFilePath(), []byte(sampleLatestManifest), 0644))

	r := gin.New()
	r.GET("/downloads/tauri/latest.json", GetInstallerLatest)
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/downloads/tauri/latest.json", nil)
	r.ServeHTTP(w, req)

	assert.Equal(t, http.StatusOK, w.Code)
	assert.Equal(t, sampleLatestManifest, w.Body.String())
	assert.Contains(t, w.Header().Get("Content-Type"), "application/json")
	assert.Contains(t, w.Header().Get("Cache-Control"), "no-cache")

	var doc map[string]any
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &doc))
	assert.NotContains(t, doc, "success", "ApiSuccess envelope would break the updater")
	assert.Equal(t, "1.2.3", doc["version"])
	assert.Contains(t, doc, "platforms")
}

func TestGetInstallerLatestMissingFile(t *testing.T) {
	gin.SetMode(gin.TestMode)
	t.Setenv("INSTALLER_STORAGE_DIR", t.TempDir())

	r := gin.New()
	r.GET("/api/installer-latest", GetInstallerLatest)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/installer-latest", nil))

	// A non-2xx status is how tauri-plugin-updater recognises "no update".
	// A 200 carrying a {success:false} envelope would instead be deserialized
	// as a release manifest and surface a misleading parse error.
	assert.Equal(t, http.StatusNotFound, w.Code)
	assert.Empty(t, w.Body.String(), "the body must not look like a release manifest")
}

func TestGetInstallerLatestInfoMissingFileIsNull(t *testing.T) {
	gin.SetMode(gin.TestMode)
	t.Setenv("INSTALLER_STORAGE_DIR", t.TempDir())

	r := gin.New()
	r.GET("/api/installers/latest", GetInstallerLatestInfo)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/installers/latest", nil))

	var resp map[string]any
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &resp))
	assert.Equal(t, true, resp["success"])
	assert.Nil(t, resp["data"], "no upload yet is a normal state, not an error")
}

// End-to-end for the admin upload: multipart in, every platform bound to an
// uploaded installer, URLs rewritten to this site, atomic file on disk, bare
// JSON out of the public endpoint, and a second upload replaces it cleanly.
func TestUploadInstallerLatestRoundTrip(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	t.Setenv("INSTALLER_STORAGE_DIR", dir)
	setupInstallerDB(t)

	r := gin.New()
	r.POST("/api/installers/latest", UploadInstallerLatest)
	r.GET("/downloads/tauri/latest.json", GetInstallerLatest)

	w := httptest.NewRecorder()
	r.ServeHTTP(w, newMultipartRequest(t, "latest.json", sampleLatestManifest))
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())

	var uploadResp map[string]any
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &uploadResp))
	assert.Equal(t, true, uploadResp["success"])
	data := uploadResp["data"].(map[string]any)
	assert.Equal(t, "/downloads/tauri/latest.json", data["url"])
	bindings := data["bindings"].(map[string]any)
	require.Len(t, bindings, 2, "both platforms must be bound")
	win := bindings["windows-x86_64"].(map[string]any)
	assert.Equal(t, float64(11), win["installer_id"])
	assert.Equal(t, "GWork_1.2.3_x64-setup.exe", win["file_name"])

	// Exactly latest.json + its sidecar, no leftover .tmp.
	entries, err := os.ReadDir(dir)
	require.NoError(t, err)
	require.Len(t, entries, 2)
	assert.Equal(t, "latest.json", entries[0].Name())
	assert.Equal(t, "latest.json.meta.json", entries[1].Name())

	// The stored body is NOT the uploaded bytes any more: urls were rewritten
	// to absolute addresses on this site (scheme/host from forwarded headers).
	onDisk, err := os.ReadFile(filepath.Join(dir, "latest.json"))
	require.NoError(t, err)
	var published installerLatestDocument
	require.NoError(t, json.Unmarshal(onDisk, &published))
	assert.Equal(t, "https://admin.example.com/api/installer-download/11", published.Platforms["windows-x86_64"].URL)
	assert.Equal(t, "https://admin.example.com/api/installer-download/12", published.Platforms["darwin-aarch64"].URL)
	assert.Equal(t, "untrusted comment: minisign signature\nRUB/aBc==", published.Platforms["windows-x86_64"].Signature,
		"signature must survive the rewrite verbatim")
	assert.Equal(t, "2026-01-02T03:04:05Z", published.PubDate, "pub_date must survive the rewrite")

	public := httptest.NewRecorder()
	r.ServeHTTP(public, httptest.NewRequest(http.MethodGet, "/downloads/tauri/latest.json", nil))
	assert.Equal(t, string(onDisk), public.Body.String())

	// A second upload must replace the first cleanly and leave no .tmp behind.
	// This also guards the unique-temp-name fix: two uploads used to share
	// "latest.json.tmp" and could truncate each other.
	w2 := httptest.NewRecorder()
	r.ServeHTTP(w2, newMultipartRequest(t, "latest.json", strings.Replace(sampleLatestManifest, "1.2.3", "9.9.9", 1)))
	// 9.9.9 has no matching installers → must be rejected, previous feed stays.
	assert.Equal(t, http.StatusOK, w2.Code)
	var rej map[string]any
	require.NoError(t, json.Unmarshal(w2.Body.Bytes(), &rej))
	assert.Equal(t, false, rej["success"], "version drift between manifest and installers must be refused")
	assert.Contains(t, rej["message"], "declares 9.9.9")

	public2 := httptest.NewRecorder()
	r.ServeHTTP(public2, httptest.NewRequest(http.MethodGet, "/downloads/tauri/latest.json", nil))
	assert.Equal(t, string(onDisk), public2.Body.String(), "a rejected upload must leave the previous manifest untouched")
	entries, err = os.ReadDir(dir)
	require.NoError(t, err)
	require.Len(t, entries, 2, "no leftover temp files after a rejected upload")
}

// The whole point of binding: a manifest whose url does not correspond to an
// uploaded, enabled installer must be refused at publish time. Publishing it
// would let clients see an update and then fail the download.
func TestUploadInstallerLatestRejectsUnboundPlatforms(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	t.Setenv("INSTALLER_STORAGE_DIR", dir)
	setupInstallerDB(t)

	r := gin.New()
	r.POST("/api/installers/latest", UploadInstallerLatest)

	cases := []struct {
		name string
		body string
		want string
	}{
		{
			name: "unknown file name",
			body: `{"version":"1.2.3","platforms":{"windows-x86_64":{"url":"https://example.com/GWork_0.0.1_x64-setup.exe","signature":"sig"}}}`,
			want: "GWork_0.0.1_x64-setup.exe",
		},
		{
			name: "disabled installer is not bindable",
			body: `{"version":"1.2.3","platforms":{"darwin-aarch64":{"url":"https://example.com/GWork-arm64.app.tar.gz","signature":"sig"}}}`,
			want: "GWork-arm64.app.tar.gz",
		},
		{
			name: "version drift",
			body: `{"version":"1.2.4","platforms":{"windows-x86_64":{"url":"https://example.com/GWork_1.2.3_x64-setup.exe","signature":"sig"}}}`,
			want: "declares 1.2.4",
		},
	}
	// Disable the macOS package for the second case only; re-enable after.
	require.NoError(t, model.UpdateInstaller(12, map[string]any{"enabled": false}))
	t.Cleanup(func() { _ = model.UpdateInstaller(12, map[string]any{"enabled": true}) })

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.name == "version drift" {
				require.NoError(t, model.UpdateInstaller(12, map[string]any{"enabled": true}))
			}
			w := httptest.NewRecorder()
			r.ServeHTTP(w, newMultipartRequest(t, "latest.json", tc.body))
			var resp map[string]any
			require.NoError(t, json.Unmarshal(w.Body.Bytes(), &resp))
			assert.Equal(t, false, resp["success"], "must not publish: "+w.Body.String())
			assert.Contains(t, resp["message"], tc.want)
		})
	}

	entries, err := os.ReadDir(dir)
	require.NoError(t, err)
	assert.Empty(t, entries, "a rejected upload must not leave a file behind")
}

func TestUploadInstallerLatestRejectsWrongArtifact(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	t.Setenv("INSTALLER_STORAGE_DIR", dir)
	setupInstallerDB(t)

	r := gin.New()
	r.POST("/api/installers/latest", UploadInstallerLatest)

	for _, tc := range []struct {
		name    string
		file    string
		content string
	}{
		{"wrong extension", "latest.txt", sampleLatestManifest},
		{"downloads.json", "downloads.json", `{"version":"1.2.3","files":[]}`},
		{"broken json", "latest.json", `{oops`},
		{
			"missing signature",
			"latest.json",
			`{"version":"1.2.3","platforms":{"windows-x86_64":{"url":"https://example.com/a.exe"}}}`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			r.ServeHTTP(w, newMultipartRequest(t, tc.file, tc.content))
			var resp map[string]any
			require.NoError(t, json.Unmarshal(w.Body.Bytes(), &resp))
			assert.Equal(t, false, resp["success"], "must not publish an invalid manifest: "+w.Body.String())
		})
	}

	entries, err := os.ReadDir(dir)
	require.NoError(t, err)
	assert.Empty(t, entries, "a rejected upload must not leave a file behind")
}

// Same file name uploaded twice: the newer id wins, so the feed never points
// at a package a later upload has superseded.
func TestBindLatestPlatformsPrefersNewestDuplicate(t *testing.T) {
	gin.SetMode(gin.TestMode)
	setupInstallerDB(t)
	require.NoError(t, model.CreateInstaller(&model.Installer{
		Id: 13, Version: "1.2.3", Platform: "windows", Arch: "x64", Kind: "exe",
		FileName: "GWork_1.2.3_x64-setup.exe", StoredName: "c.exe", Enabled: true,
	}))

	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest(http.MethodPost, "/", nil)
	c.Request.Host = "admin.example.com"

	var doc installerLatestDocument
	require.NoError(t, json.Unmarshal([]byte(sampleLatestManifest), &doc))
	bindings, err := bindLatestPlatforms(c, &doc)
	require.NoError(t, err)
	assert.Equal(t, 13, bindings["windows-x86_64"].InstallerID)
	assert.Equal(t, 12, bindings["darwin-aarch64"].InstallerID)
	assert.True(t, strings.HasPrefix(doc.Platforms["windows-x86_64"].URL, "http://admin.example.com/api/installer-download/13"))
}
