/* ===== app-gitdiff.js ===== */
/* Filer Panel Git Diff 面板：三态检测、文件列表（带勾选）、Diff Viewer 内联查看、精确提交 */

(function() {
    // ---- DOM 元素 ----
    // 视图切换按钮现位于左侧主侧边栏底部（.sidebar-footer-icons），data-view = files | gitdiff
    var tabs = document.querySelectorAll('.filer-view-btn');
    var tabContents = document.querySelectorAll('.filer-tab-content');
    var gitUnavailable = document.getElementById('gitUnavailable');
    var gitUninitialized = document.getElementById('gitUninitialized');
    var gitDiffPanel = document.getElementById('gitDiffPanel');
    // Git 变更计数角标：入口按钮可能有多处（专注模式文件树面板头部），统一按类查询同步更新
    var gitBadges = document.querySelectorAll('.git-badge');
    var gitBranch = document.getElementById('gitBranch');
    var gitDiffFileList = document.getElementById('gitDiffFileList');
    var gitDiffEmpty = document.getElementById('gitDiffEmpty');
    var gitInitBtn = document.getElementById('gitInitBtn');
    var gitInitCommit = document.getElementById('gitInitCommit');
    var gitCommitBtn = document.getElementById('gitCommitBtn');
    var gitCommitMsg = document.getElementById('gitCommitMsg');
    var gitCommitBar = document.getElementById('gitCommitBar');
    var gitSelectAll = document.getElementById('gitSelectAll');
    var gitRefreshBtn = document.getElementById('gitRefreshBtn');

    // Diff Viewer / File Viewer 元素（内联在 main-area 内）
    var gitDiffViewer = document.getElementById('gitDiffViewer');
    var gitViewerLabel = document.getElementById('gitViewerLabel');
    var gitViewerFile = document.getElementById('gitViewerFile');
    var gitViewerContent = document.getElementById('gitViewerContent');
    var gitViewerClose = document.getElementById('gitViewerClose');
    var chatReviewResizeHandle = document.getElementById('chatReviewResizeHandle');
    var mainArea = document.querySelector('.main-area');
    // main-area 子视图引用
    var welcomeView = document.getElementById('welcomeView');
    var chatView = document.getElementById('chatView');
    var codeEditorPane = document.getElementById('codeEditorPane');

    // ---- 状态 ----
    var gitStatus = null;
    var isInitializing = false;

    // ---- Code 模式项目根：git 接口按所选项目重定向（chat 模式为空串）----
    function gitRoot() {
        return (window.appMode === 'code' && window.currentProjectRoot) ? window.currentProjectRoot : '';
    }
    function gitRootQ(sep) {
        var r = gitRoot();
        return r ? (sep || '&') + 'root=' + encodeURIComponent(r) : '';
    }
    var viewerMode = null; // 'diff' | 'file' | null

    // ---- 刷新按钮 ----
    if (gitRefreshBtn) {
        gitRefreshBtn.addEventListener('click', function() {
            loadGitStatus();
        });
    }

    // ---- 视图切换（项目 / Git 审查）----
    // 切换入口在左侧主侧边栏的 .filer-view-btn；内容面板仍是 #tabContentFiles / #tabContentGitdiff。
    // 同步 window.filerView + body[data-filer-view]，供 CSS 显隐中间编辑器、app-code.js 刷新中间区。
    function applyFilerView(view, opts) {
        opts = opts || {};
        // 切换视图前先关掉可能打开的 diff/文件浮层，避免它继续占据编辑器列
        if (diffViewerActive) closeDiffViewer();
        tabs.forEach(function(t) { t.classList.toggle('active', t.getAttribute('data-view') === view); });
        var contentId = 'tabContent' + view.charAt(0).toUpperCase() + view.slice(1);
        tabContents.forEach(function(tc) { tc.classList.toggle('active', tc.id === contentId); });

        window.filerView = view;
        try { document.body.dataset.filerView = view; } catch (e) {}

        if (view === 'gitdiff') loadGitStatus();
        // 中间区按视图刷新（Git 视图隐藏 Code 编辑器）
        if (typeof window.refreshCenterPane === 'function') window.refreshCenterPane();
        if (opts.persist !== false) {
            try { localStorage.setItem('filer-active-tab', view); } catch (e) {}
        }
    }

    tabs.forEach(function(tab) {
        tab.addEventListener('click', function() {
            applyFilerView(this.getAttribute('data-view'));
        });
    });

    // 恢复上次视图（键名沿用 'filer-active-tab'）
    var savedTab = localStorage.getItem('filer-active-tab');
    // 历史遗留值 'tasks' 回退到 'files'
    if (savedTab === 'tasks') { savedTab = 'files'; try { localStorage.setItem('filer-active-tab', 'files'); } catch (e) {} }
    if (savedTab === 'gitdiff') {
        applyFilerView('gitdiff', { persist: false });
    } else {
        // 默认项目视图：仅初始化状态，不额外持久化
        window.filerView = 'files';
        try { document.body.dataset.filerView = 'files'; } catch (e) {}
    }

    // ---- 显示/隐藏状态区 ----
    function showState(state) {
        if (gitUnavailable) gitUnavailable.style.display = 'none';
        if (gitUninitialized) gitUninitialized.style.display = 'none';
        if (gitDiffPanel) gitDiffPanel.style.display = 'none';

        if (state === 'unavailable' && gitUnavailable) gitUnavailable.style.display = '';
        else if (state === 'uninitialized' && gitUninitialized) gitUninitialized.style.display = '';
        else if (state === 'ready' && gitDiffPanel) gitDiffPanel.style.display = '';
    }

    // ---- 加载 Git 状态 ----
    function loadGitStatus() {
        // Git 审查仅在 Code 模式且已选项目时才有意义：
        // - chat 模式没有文件树/审查面板，不应查询
        // - code 模式未选项目时，没有目标仓库，避免误显示启动工作区的变更
        if (window.appMode !== 'code' || !window.currentProjectRoot) {
            updateBadge(0);
            return;
        }
        var rootQ = '?root=' + encodeURIComponent(window.currentProjectRoot);
        fetch('/web/chat/git/status' + rootQ)
            .then(function(r) { return r.json(); })
            .then(function(res) {
                var data = (res && res.data) ? res.data : {};
                gitStatus = data;

                if (!data.gitAvailable) {
                    showState('unavailable');
                    pushFilerGitColors([]);
                    return;
                }
                if (!data.initialized) {
                    showState('uninitialized');
                    updateBadge(0);
                    pushFilerGitColors([]);
                    return;
                }

                showState('ready');
                renderBranch(data.branch);
                renderFileList(data);
                updateBadge(
                    (data.changed || []).length +
                    (data.staged || []).length +
                    (data.untracked || []).length
                );
                // 文件树着色复用本次结果（提交/暂存/变更后自动同步）
                pushFilerGitColors(buildFilesArray(data));
            })
            .catch(function(e) {
                console.error('[gitdiff] status error', e);
                showState('unavailable');
            });
    }

    // ---- 渲染分支名 ----
    function renderBranch(branch) {
        if (gitBranch) gitBranch.textContent = branch || '--';
    }

    // ---- 组装逐文件列表（status 分桶 + type 变更类型，图标/着色按 type 区分）----
    function buildFilesArray(data) {
        var files = [];
        // 优先读后端逐文件列表；旧版后端无 files 字段时回退三大桶拼装
        if (data.files && data.files.length) {
            data.files.forEach(function(f) {
                if (f && f.path) {
                    files.push({ path: f.path, status: f.status || 'M', type: f.type || 'M' });
                }
            });
        } else {
            (data.staged || []).forEach(function(p) {
                files.push({ path: p, status: 'S', type: 'M' });
            });
            (data.changed || []).forEach(function(p) {
                files.push({ path: p, status: 'M', type: 'M' });
            });
            (data.untracked || []).forEach(function(p) {
                files.push({ path: p, status: '?', type: 'U' });
            });
        }
        return files;
    }

    // ---- 推送状态给文件树着色（app-filer.js 复用本次请求结果，零额外 git 调用）----
    function pushFilerGitColors(files) {
        if (typeof window.filerOnGitStatus === 'function') {
            window.filerOnGitStatus(files);
        }
    }

    // ---- 渲染文件列表（带 checkbox）----
    function renderFileList(data) {
        if (!gitDiffFileList) return;

        // 在清空列表前，记录当前已勾选的文件路径
        var prevChecked = {};
        var hasPrevState = false;
        gitDiffFileList.querySelectorAll('.git-file-checkbox').forEach(function(cb) {
            hasPrevState = true;
            if (cb.checked) prevChecked[cb.getAttribute('data-path')] = true;
        });

        gitDiffFileList.innerHTML = '';

        var files = buildFilesArray(data);

        if (files.length === 0) {
            if (gitDiffEmpty) gitDiffEmpty.style.display = '';
            gitDiffFileList.style.display = 'none';
            if (gitCommitBar) gitCommitBar.style.display = 'none';
            return;
        }
        if (gitDiffEmpty) gitDiffEmpty.style.display = 'none';
        gitDiffFileList.style.display = '';
        if (gitCommitBar) gitCommitBar.style.display = '';

        files.forEach(function(file) {
            var item = document.createElement('div');
            item.className = 'git-file-item';

            // checkbox：如果之前有选中状态则恢复，否则默认全选
            var cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.className = 'git-file-checkbox';
            cb.checked = hasPrevState ? !!prevChecked[file.path] : true;
            cb.setAttribute('data-path', file.path);
            cb.addEventListener('click', function(e) {
                e.stopPropagation(); // 防止触发外层 click 打开 diff
                syncSelectAll();
            });

            // 状态图标：轮廓样式，按变更类型区分（新增 + / 修改 ● / 删除 −，未跟踪视同新增）
            var statusSpan = document.createElement('span');
            statusSpan.className = 'git-status-icon ' + file.type;

            // 文件名（主）+ 所在目录（次）：优先保证文件名可见，长路径不再把名字挤没
            var slash = file.path.lastIndexOf('/');
            var fileName = slash >= 0 ? file.path.substring(slash + 1) : file.path;
            var dirPath = slash >= 0 ? file.path.substring(0, slash) : '';

            var pathSpan = document.createElement('span');
            pathSpan.className = 'git-file-path';
            pathSpan.title = file.path;
            var nameEl = document.createElement('span');
            nameEl.className = 'git-file-name';
            nameEl.textContent = fileName;
            pathSpan.appendChild(nameEl);
            if (dirPath) {
                var dirEl = document.createElement('span');
                dirEl.className = 'git-file-dir';
                dirEl.textContent = dirPath;
                pathSpan.appendChild(dirEl);
            }

            item.appendChild(cb);
            item.appendChild(statusSpan);
            item.appendChild(pathSpan);

            item.setAttribute('data-status', file.status);

            // 点击文件行打开 diff viewer
            item.addEventListener('click', function(e) {
                // 避免点 checkbox 时也触发
                if (e.target === cb) return;
                openDiffViewer(file.path, file.status, file.type);
            });

            gitDiffFileList.appendChild(item);
        });
    }

    // ---- 同步全选 checkbox 状态 ----
    function syncSelectAll() {
        if (!gitSelectAll || !gitDiffFileList) return;
        var all = gitDiffFileList.querySelectorAll('.git-file-checkbox');
        var checked = gitDiffFileList.querySelectorAll('.git-file-checkbox:checked');
        gitSelectAll.checked = (all.length > 0 && all.length === checked.length);
    }

    // ---- 全选/取消全选 ----
    if (gitSelectAll) {
        gitSelectAll.addEventListener('change', function() {
            if (!gitDiffFileList) return;
            var cbs = gitDiffFileList.querySelectorAll('.git-file-checkbox');
            var val = this.checked;
            cbs.forEach(function(cb) { cb.checked = val; });
        });
    }

    // ---- 获取选中的文件路径列表 ----
    function getSelectedFiles() {
        if (!gitDiffFileList) return [];
        var checked = gitDiffFileList.querySelectorAll('.git-file-checkbox:checked');
        var paths = [];
        checked.forEach(function(cb) {
            var p = cb.getAttribute('data-path');
            if (p) paths.push(p);
        });
        return paths;
    }

    // ---- 根据文件扩展名推测语言（用于 hljs）----
    function guessLang(path) {
        var ext = (path || '').replace(/.*\./, '').toLowerCase();
        var map = {
            js: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript',
            java: 'java', kt: 'kotlin', kts: 'kotlin',
            py: 'python', rb: 'ruby', go: 'go', rs: 'rust',
            c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp',
            cs: 'csharp', fs: 'fsharp',
            scala: 'scala', clj: 'clojure', ex: 'elixir', exs: 'elixir',
            html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml',
            css: 'css', scss: 'scss', less: 'less', sass: 'scss',
            json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'ini',
            md: 'markdown', markdown: 'markdown',
            sql: 'sql', sh: 'bash', bash: 'bash', zsh: 'bash',
            dockerfile: 'dockerfile', makefile: 'makefile',
            gradle: 'groovy', groovy: 'groovy',
            lua: 'lua', r: 'r', pl: 'perl', pm: 'perl',
            swift: 'swift', dart: 'dart',
            vue: 'xml', svelte: 'xml',
            properties: 'properties', conf: 'nginx', nginx: 'nginx',
            ini: 'ini', cfg: 'ini',
            txt: 'plaintext'
        };
        // 特殊文件名
        var name = (path || '').replace(/.*\//, '').toLowerCase();
        if (name === 'makefile' || name === 'gnumakefile') return 'makefile';
        if (name === 'dockerfile') return 'dockerfile';
        if (name === '.gitignore' || name === '.gitattributes') return 'bash';
        if (name === 'jenkinsfile') return 'groovy';
        if (name === 'vagrantfile') return 'ruby';
        return map[ext] || '';
    }

    // ---- 格式化文件大小 ----
    function formatSize(bytes) {
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
        return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    }

    // ---- File Viewer / Diff Viewer：Monaco 宿主与状态 ----
    var diffViewerActive = false;

    var fileViewerEditor = null;      // 文件查看器：只读 Monaco 编辑器（懒创建）
    var diffViewerEditor = null;      // Diff 查看器：Monaco DiffEditor（懒创建）
    var viewerFileModel = null;       // 文件查看器当前 model
    var viewerDiffModels = null;      // { original, modified }
    var VIEWER_LARGE_LIMIT = 1500000; // 与 app-code.js 一致：超阈值 plaintext + 关补全
    // 大文件 diff 计算预算（毫秒）：Monaco 的 diff 是同步主线程计算，超大文件不设预算会直接卡死页面。
    var VIEWER_DIFF_BUDGET_MS = 2500;

    // viewer 代次：每次 open/close 自增。Monaco 为 AMD 异步加载、内容为异步 fetch，
    // 回调返回时用户可能已关闭 viewer 或切到了另一个文件。所有异步回调必须先校验代次，
    // 否则会：1) 关闭后仍创建隐藏 model（内存泄漏）；2) 慢响应覆盖后点击的新文件（竞态）。
    var viewerGeneration = 0;
    function beginViewerRequest() { return ++viewerGeneration; }
    function viewerStale(gen) { return gen !== viewerGeneration; }

    // chat 模式审查分栏：左右两侧各保留 300px，7px 手柄计入可用宽度。
    var CHAT_REVIEW_MIN_WIDTH = 300;
    var CHAT_REVIEW_HANDLE_WIDTH = 7;
    var CHAT_REVIEW_MIN_TOTAL_WIDTH = CHAT_REVIEW_MIN_WIDTH * 2 + CHAT_REVIEW_HANDLE_WIDTH;
    var CHAT_REVIEW_WIDTH_STORAGE_KEY = 'chat-review-chat-width';
    var chatReviewPreferredWidth = null;
    var chatReviewResizeActive = false;
    var chatReviewResizeObserver = null;
    var chatReviewDrag = null;

    function readChatReviewPreferredWidth() {
        if (chatReviewPreferredWidth != null) return chatReviewPreferredWidth;
        try {
            var stored = localStorage.getItem(CHAT_REVIEW_WIDTH_STORAGE_KEY);
            var parsed = stored == null ? NaN : Number(stored);
            if (isFinite(parsed) && parsed > 0) chatReviewPreferredWidth = parsed;
        } catch (e) {}
        return chatReviewPreferredWidth;
    }

    function chatReviewSplit(containerWidth, requestedChatWidth) {
        var width = Number(containerWidth);
        if (!isFinite(width) || width < 0) width = 0;
        if (width < CHAT_REVIEW_MIN_TOTAL_WIDTH) {
            return { narrow: true, chatWidth: 0, viewerWidth: width, maxChatWidth: 0 };
        }
        var maxChatWidth = width - CHAT_REVIEW_MIN_WIDTH - CHAT_REVIEW_HANDLE_WIDTH;
        var requested = Number(requestedChatWidth);
        if (!isFinite(requested)) requested = (width - CHAT_REVIEW_HANDLE_WIDTH) / 2;
        var chatWidth = Math.max(CHAT_REVIEW_MIN_WIDTH, Math.min(maxChatWidth, requested));
        return {
            narrow: false,
            chatWidth: chatWidth,
            viewerWidth: width - chatWidth - CHAT_REVIEW_HANDLE_WIDTH,
            maxChatWidth: maxChatWidth
        };
    }

    function getChatReviewMainAreaWidth() {
        if (!mainArea) return 0;
        var width = Number(mainArea.clientWidth);
        if ((!isFinite(width) || width <= 0) && typeof mainArea.getBoundingClientRect === 'function') {
            var rect = mainArea.getBoundingClientRect();
            if (rect && isFinite(Number(rect.width))) width = Number(rect.width);
        }
        return isFinite(width) && width > 0 ? width : 0;
    }

    function applyChatReviewSplit(split) {
        if (!split) return;
        if (document.body && document.body.classList) {
            document.body.classList.toggle('chat-review-narrow', split.narrow);
        }
        var rootStyle = document.documentElement && document.documentElement.style;
        if (!split.narrow && rootStyle && typeof rootStyle.setProperty === 'function') {
            rootStyle.setProperty('--chat-review-chat-width', split.chatWidth + 'px');
        }
        if (chatReviewResizeHandle) {
            chatReviewResizeHandle.setAttribute('aria-valuemin', CHAT_REVIEW_MIN_WIDTH);
            chatReviewResizeHandle.setAttribute('aria-valuemax', split.narrow ? CHAT_REVIEW_MIN_WIDTH : split.maxChatWidth);
            chatReviewResizeHandle.setAttribute('aria-valuenow', split.narrow ? CHAT_REVIEW_MIN_WIDTH : split.chatWidth);
        }
    }

    function syncChatReviewLayout() {
        if (!diffViewerActive || window.appMode === 'code') return null;
        var width = getChatReviewMainAreaWidth();
        var preferred = readChatReviewPreferredWidth();
        var requested = preferred == null ? (width - CHAT_REVIEW_HANDLE_WIDTH) / 2 : preferred;
        var split = chatReviewSplit(width, requested);
        applyChatReviewSplit(split);
        return split;
    }

    function persistChatReviewPreferredWidth() {
        if (chatReviewPreferredWidth == null || !isFinite(chatReviewPreferredWidth)) return;
        try { localStorage.setItem(CHAT_REVIEW_WIDTH_STORAGE_KEY, String(chatReviewPreferredWidth)); } catch (e) {}
    }

    function handleChatReviewPointerDown(event) {
        if (!event || (event.button != null && event.button !== 0) || event.isPrimary === false
            || !diffViewerActive || window.appMode === 'code' || !chatView
            || !chatView.classList.contains('active')) return;
        var split = syncChatReviewLayout();
        if (!split || split.narrow) return;
        if (event.preventDefault) event.preventDefault();
        if (event.stopPropagation) event.stopPropagation();

        var pointerId = typeof event.pointerId === 'number' ? event.pointerId : null;
        chatReviewDrag = {
            pointerId: pointerId,
            startX: Number(event.clientX) || 0,
            startWidth: split.chatWidth
        };
        chatReviewResizeHandle.classList.add('dragging');
        document.body.classList.add('chat-review-resizing');
        document.addEventListener('pointermove', handleChatReviewPointerMove, true);
        document.addEventListener('pointerup', handleChatReviewPointerEnd, true);
        document.addEventListener('pointercancel', handleChatReviewPointerEnd, true);
        window.addEventListener('blur', handleChatReviewWindowBlur);
        if (pointerId != null && typeof chatReviewResizeHandle.setPointerCapture === 'function') {
            try { chatReviewResizeHandle.setPointerCapture(pointerId); } catch (e) {}
        }
    }

    function handleChatReviewPointerMove(event) {
        if (!chatReviewDrag || (chatReviewDrag.pointerId != null && event.pointerId != null
            && event.pointerId !== chatReviewDrag.pointerId)) return;
        if (event.preventDefault) event.preventDefault();
        if (event.stopPropagation) event.stopPropagation();
        var clientX = Number(event.clientX);
        if (!isFinite(clientX)) return;
        var width = getChatReviewMainAreaWidth();
        var requested = chatReviewDrag.startWidth + clientX - chatReviewDrag.startX;
        var split = chatReviewSplit(width, requested);
        applyChatReviewSplit(split);
        if (split.narrow) {
            finishChatReviewDrag(false);
            return;
        }
        chatReviewPreferredWidth = split.chatWidth;
    }

    function handleChatReviewPointerEnd(event) {
        if (!chatReviewDrag || (event && chatReviewDrag.pointerId != null && event.pointerId != null
            && event.pointerId !== chatReviewDrag.pointerId)) return;
        if (event && event.preventDefault) event.preventDefault();
        if (event && event.stopPropagation) event.stopPropagation();
        finishChatReviewDrag(true);
    }

    function handleChatReviewWindowBlur() {
        finishChatReviewDrag(true);
    }

    function finishChatReviewDrag(persist) {
        if (!chatReviewDrag) return;
        var pointerId = chatReviewDrag.pointerId;
        chatReviewDrag = null;
        document.removeEventListener('pointermove', handleChatReviewPointerMove, true);
        document.removeEventListener('pointerup', handleChatReviewPointerEnd, true);
        document.removeEventListener('pointercancel', handleChatReviewPointerEnd, true);
        window.removeEventListener('blur', handleChatReviewWindowBlur);
        if (chatReviewResizeHandle) {
            chatReviewResizeHandle.classList.remove('dragging');
            if (pointerId != null && typeof chatReviewResizeHandle.releasePointerCapture === 'function') {
                try { chatReviewResizeHandle.releasePointerCapture(pointerId); } catch (e) {}
            }
        }
        if (document.body && document.body.classList) document.body.classList.remove('chat-review-resizing');
        if (persist) persistChatReviewPreferredWidth();
    }

    function handleChatReviewKeyDown(event) {
        if (!event || !diffViewerActive || window.appMode === 'code' || !chatView
            || !chatView.classList.contains('active')) return;
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight'
            && event.key !== 'Home' && event.key !== 'End') return;
        var split = syncChatReviewLayout();
        if (!split || split.narrow) return;
        var step = event.shiftKey ? 100 : 24;
        var requested = split.chatWidth;
        if (event.key === 'ArrowLeft') requested -= step;
        else if (event.key === 'ArrowRight') requested += step;
        else if (event.key === 'Home') requested = CHAT_REVIEW_MIN_WIDTH;
        else if (event.key === 'End') requested = split.maxChatWidth;
        split = chatReviewSplit(getChatReviewMainAreaWidth(), requested);
        if (split.narrow) return;
        chatReviewPreferredWidth = split.chatWidth;
        applyChatReviewSplit(split);
        persistChatReviewPreferredWidth();
        if (event.preventDefault) event.preventDefault();
        if (event.stopPropagation) event.stopPropagation();
    }

    function handleChatReviewAreaResize() {
        var split = syncChatReviewLayout();
        if (chatReviewDrag && (!split || split.narrow)) finishChatReviewDrag(false);
    }

    function startChatReviewResize() {
        if (window.appMode === 'code' || !mainArea || !chatReviewResizeHandle) return;
        if (!chatReviewResizeActive) {
            chatReviewResizeHandle.addEventListener('pointerdown', handleChatReviewPointerDown);
            chatReviewResizeHandle.addEventListener('keydown', handleChatReviewKeyDown);
            window.addEventListener('resize', handleChatReviewAreaResize);
            var Observer = window.ResizeObserver;
            if (typeof Observer === 'function') {
                try {
                    chatReviewResizeObserver = new Observer(handleChatReviewAreaResize);
                    chatReviewResizeObserver.observe(mainArea);
                } catch (e) { chatReviewResizeObserver = null; }
            }
            chatReviewResizeActive = true;
        }
        syncChatReviewLayout();
    }

    function stopChatReviewResize() {
        finishChatReviewDrag(true);
        if (chatReviewResizeActive) {
            if (chatReviewResizeHandle) {
                chatReviewResizeHandle.removeEventListener('pointerdown', handleChatReviewPointerDown);
                chatReviewResizeHandle.removeEventListener('keydown', handleChatReviewKeyDown);
            }
            window.removeEventListener('resize', handleChatReviewAreaResize);
            if (chatReviewResizeObserver) chatReviewResizeObserver.disconnect();
            chatReviewResizeObserver = null;
            chatReviewResizeActive = false;
        }
        if (document.body && document.body.classList) document.body.classList.remove('chat-review-narrow');
        var rootStyle = document.documentElement && document.documentElement.style;
        if (rootStyle && typeof rootStyle.removeProperty === 'function') rootStyle.removeProperty('--chat-review-chat-width');
    }

    // model 释放助手：必须先 setModel(null) 再 dispose，避免编辑器短暂引用已销毁 model。
    function releaseFileViewerModel() {
        if (fileViewerEditor) { try { fileViewerEditor.setModel(null); } catch (e) {} }
        if (viewerFileModel) { try { viewerFileModel.dispose(); } catch (e) {} }
        viewerFileModel = null;
    }
    function releaseDiffViewerModels() {
        if (diffViewerEditor) { try { diffViewerEditor.setModel(null); } catch (e) {} }
        if (viewerDiffModels) {
            try { viewerDiffModels.original.dispose(); } catch (e) {}
            try { viewerDiffModels.modified.dispose(); } catch (e) {}
        }
        viewerDiffModels = null;
    }

    var gitViewerInfoBar = document.getElementById('gitViewerInfoBar');
    var gitViewerMsg = document.getElementById('gitViewerMsg');
    var gitViewerFileHost = document.getElementById('gitViewerFileHost');
    var gitViewerDiffHost = document.getElementById('gitViewerDiffHost');
    /* 产物预览宿主（HTML/图片/PDF/音视频）。与两个 Monaco 宿主互斥：
       任何走 Monaco 或消息占位的分支都必须先调 clearArtifactPreview()，
       否则上一次预览的 iframe 会残留在查看器里与新内容叠在一起。 */
    var gitViewerPreviewHost = document.getElementById('gitViewerPreviewHost');

    /* 清空预览宿主：innerHTML='' 会让 iframe 卸载文档（动画停止、音视频停止播放），
       关闭查看器 / 切到别的模式时必须调用，否则后台还在跑动画占 CPU。 */
    function clearArtifactPreview() {
        if (!gitViewerPreviewHost) return;
        gitViewerPreviewHost.innerHTML = '';
        gitViewerPreviewHost.style.display = 'none';
    }

    // 消息占位（loading/错误/无差异等）：隐藏两个 Monaco 宿主
    function showViewerMsg(text, isError) {
        if (!gitViewerMsg) return;
        clearArtifactPreview();
        gitViewerMsg.innerHTML = '<div class="git-viewer-msg-inner"' + (isError ? ' style="color:var(--color-danger)"' : '') + '>'
            + escapeHtml(text) + '</div>';
        gitViewerMsg.style.display = 'block';
        if (gitViewerInfoBar) gitViewerInfoBar.style.display = 'none';
        if (gitViewerFileHost) gitViewerFileHost.style.display = 'none';
        if (gitViewerDiffHost) gitViewerDiffHost.style.display = 'none';
    }

    // 只读文件查看器（懒创建单实例，切换 model）
    function ensureFileViewerEditor() {
        if (fileViewerEditor) return fileViewerEditor;
        var monaco = window.__monacoGet && window.__monacoGet();
        if (!monaco || !gitViewerFileHost) return null;
        fileViewerEditor = monaco.editor.create(gitViewerFileHost, {
            model: null,
            theme: window.__monacoThemeName(),
            readOnly: true,
            domReadOnly: true,
            fontSize: 13,
            fontFamily: window.__monacoFontFamily,
            lineHeight: 1.6,
            lineNumbers: 'on',
            wordWrap: 'off',
            folding: true,
            showFoldingControls: 'always',
            minimap: { enabled: true, maxColumn: 80 },
            scrollBeyondLastLine: false,
            smoothScrolling: true,
            automaticLayout: true,
            renderLineHighlight: 'none',
            matchBrackets: 'always',
            bracketPairColorization: { enabled: true },
            // 滚动条尺寸与全局规范一致（theme.css --scrollbar-size: 12px），颜色/圆角/视觉收窄由 code.css 统一覆盖
            scrollbar: { useShadows: false, verticalScrollbarSize: 12, horizontalScrollbarSize: 12 },
            wordBasedSuggestions: 'currentDocument',
            quickSuggestions: { other: true, comments: false, strings: false },
            largeFileOptimizations: true,
            padding: { top: 6, bottom: 6 }
        });
        return fileViewerEditor;
    }

    // Diff 编辑器（懒创建单实例，切换 model）
    function ensureDiffEditor() {
        if (diffViewerEditor) return diffViewerEditor;
        var monaco = window.__monacoGet && window.__monacoGet();
        if (!monaco || !gitViewerDiffHost) return null;
        diffViewerEditor = monaco.editor.createDiffEditor(gitViewerDiffHost, {
            theme: window.__monacoThemeName(),
            readOnly: true,
            renderSideBySide: true,
            enableSplitViewResizing: true,
            ignoreTrimWhitespace: false,
            renderOverviewRuler: true,
            automaticLayout: true,
            fontSize: 13,
            fontFamily: window.__monacoFontFamily,
            lineHeight: 1.6,
            folding: true,
            showFoldingControls: 'always',
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            // 滚动条尺寸与全局规范一致（theme.css --scrollbar-size: 12px），颜色/圆角/视觉收窄由 code.css 统一覆盖
            scrollbar: { useShadows: false, verticalScrollbarSize: 12, horizontalScrollbarSize: 12 },
            matchBrackets: 'always',
            bracketPairColorization: { enabled: true },
            largeFileOptimizations: true,
            padding: { top: 6, bottom: 6 }
        });
        return diffViewerEditor;
    }

    // 在 code 模式下，main-area 是横向 flex：中间编辑器列（.code-editor-col，内含编辑器面板、
    // diff 浮层与底部终端）与右侧对话栏是同级列。若只显示浮层而不隐藏编辑器面板，二者会各占
    // 一半，右侧残留「代码审查」占位空白。用 body.viewer-open 类让 CSS 在 viewer 打开时隐藏
    // 编辑器面板（终端面板独立于编辑器面板，不受影响，仍可打开）——纯类控制，避免与
    // refreshCenterPane 的内联样式打架。
    function showViewer() {
        if (welcomeView) welcomeView.style.display = 'none';
        // code 模式：diff 浮层占据中间列，与右侧对话栏(#chatView, order:3)是正交的两列，
        // 不能隐藏对话栏（否则新开/切换对话会连带把中间 diff 顶掉）。仅 chat 模式下
        // viewer 改为与聊天区并排的右侧分栏（内容区 | 审查区），不再整页遮挡聊天内容。
        if (window.appMode !== 'code') {
            if (chatView) chatView.style.display = '';
            try { document.body.classList.add('chat-review-open'); } catch (e) {}
        }
        try { document.body.classList.add('viewer-open'); } catch (e) {}
        gitDiffViewer.style.display = 'flex';
        diffViewerActive = true;
        if (window.appMode !== 'code') startChatReviewResize();
    }

    function openFileViewer(path, name, rootOverride) {
        if (!gitDiffViewer) return;

        viewerMode = 'file';
        var gen = beginViewerRequest();
        // 模式互斥：diff model 与 file model 曾共用 file:///<path>，不先释放会触发
        // 「已存在相同 URI 的 model」并让旧大 model 常驻。
        releaseDiffViewerModels();

        // 显示 viewer（隐藏欢迎页/聊天视图，并在 code 模式接管编辑器列）
        showViewer();

        // 更新 header
        if (gitViewerLabel) gitViewerLabel.textContent = GourdI18n.t('git.file_content');
        if (gitViewerFile) gitViewerFile.textContent = path;

        // 清理操作栏
        var oldActions = gitDiffViewer.querySelector('.git-viewer-actions');
        if (oldActions) oldActions.remove();

        showViewerMsg(GourdI18n.t('git.loading'));

        // Monaco 为 AMD 异步加载：待就绪后再读取并渲染
        window.__monacoLoad(function () {
            if (viewerStale(gen)) return;
            var monaco = window.__monacoGet && window.__monacoGet();
            if (!monaco) { showViewerMsg(GourdI18n.t('code.editor_not_loaded'), true); return; }

            // 会话卡片可来自非当前工作区，显式 root 优先；其它入口沿用当前 code 项目根。
            var explicitRootQ = rootOverride ? '&root=' + encodeURIComponent(rootOverride) : gitRootQ();
            fetch('/web/chat/filer/read?path=' + encodeURIComponent(path) + explicitRootQ)
                .then(function(r) { return r.json(); })
                .then(function(res) {
                    if (viewerStale(gen)) return;
                    var d = (res && res.data) ? res.data : {};
                    if (res && res.code !== 200) {
                        showViewerMsg((res && res.data && res.data.message) || res.description || GourdI18n.t('git.cannot_read'), true);
                        return;
                    }
                    renderFileContentMonaco(d.content || '', d.name || name, d.size, path);
                })
                .catch(function(e) {
                    if (viewerStale(gen)) return;
                    showViewerMsg(GourdI18n.t('git.load_failed', (e && e.message) || ''), true);
                });
        });
    }

    // ---- File Viewer：Monaco 只读编辑器渲染（语法高亮 + 行号 + 折叠，替代 hljs 逐行 innerHTML）----
    function renderFileContentMonaco(content, fileName, fileSize, filePath) {
        var monaco = window.__monacoGet && window.__monacoGet();
        if (!monaco) return;
        var info = (typeof window.__monacoGuessLang === 'function') ? window.__monacoGuessLang(filePath || fileName) : { langId: 'plaintext', label: '' };
        var large = (content || '').length > VIEWER_LARGE_LIMIT;
        var langId = large ? 'plaintext' : info.langId;

        var ed = ensureFileViewerEditor();
        if (!ed) return;
        // 替换 model（旧 model dispose 释放内存，大文件不残留）
        releaseFileViewerModel();
        // URI 按用途隔离：file viewer 与 diff 的 modified 侧若共用 file:///<path>，
        // 先后打开同一文件会撞 URI。用独立 scheme 彻底避免冲突。
        var uri = monaco.Uri.parse('inmemory://gwork-file-viewer/' + encodeURI(filePath || fileName || 'file'));
        viewerFileModel = monaco.editor.createModel(content || '', langId, uri);
        ed.setModel(viewerFileModel);
        ed.updateOptions({
            wordBasedSuggestions: large ? 'off' : 'currentDocument',
            quickSuggestions: large ? { other: false, comments: false, strings: false } : { other: true, comments: false, strings: false }
        });

        // 信息栏（保留复制按钮）
        var totalLines = (content || '').split('\n').length;
        var infoHtml = '<div class="file-view-info">'
            + '<span>' + escapeHtml(fileName || '') + '</span>'
            + '<span class="file-view-info-sep">|</span>'
            + '<span>' + GourdI18n.t('git.total_lines', totalLines) + '</span>'
            + '<span class="file-view-info-sep">|</span>'
            + '<span>' + formatSize(fileSize || 0) + '</span>'
            + (info.label ? '<span class="file-view-info-sep">|</span><span>' + escapeHtml(info.label) + '</span>' : '')
            + '<span class="file-view-copy-btn" title="' + GourdI18n.t('git.copy_file') + '">' + GourdI18n.t('git.copy') + '</span>'
            + '</div>';
        if (gitViewerInfoBar) { gitViewerInfoBar.innerHTML = infoHtml; gitViewerInfoBar.style.display = ''; }
        if (gitViewerMsg) gitViewerMsg.style.display = 'none';
        clearArtifactPreview();
        if (gitViewerFileHost) gitViewerFileHost.style.display = 'block';
        if (gitViewerDiffHost) gitViewerDiffHost.style.display = 'none';

        // 复制按钮
        var copyBtn = gitViewerInfoBar ? gitViewerInfoBar.querySelector('.file-view-copy-btn') : null;
        if (copyBtn) {
            (function(rawContent, btn) {
                btn.addEventListener('click', function() {
                    if (navigator.clipboard && navigator.clipboard.writeText) {
                        navigator.clipboard.writeText(rawContent).then(function() {
                            btn.textContent = GourdI18n.t('git.copied');
                            setTimeout(function() { btn.textContent = GourdI18n.t('git.copy'); }, 1500);
                        }).catch(function() {
                            fallbackCopy(rawContent, btn);
                        });
                    } else {
                        fallbackCopy(rawContent, btn);
                    }
                });
            })(content, copyBtn);
        }
        ed.layout();
    }

    // 复制兜底方法
    function fallbackCopy(text, btn) {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); } catch(e) {}
        document.body.removeChild(ta);
        btn.textContent = GourdI18n.t('git.copied');
        setTimeout(function() { btn.textContent = GourdI18n.t('git.copy'); }, 1500);
    }

    // ---- Diff Viewer：打开内联 diff（在 main-area 内）----

    function openDiffViewer(path, status, type) {
        if (!gitDiffViewer) return;

        viewerMode = 'diff';
        var gen = beginViewerRequest();
        releaseFileViewerModel();

        // 显示 diff viewer（隐藏欢迎页/聊天视图，并在 code 模式接管编辑器列）
        showViewer();

        if (gitViewerLabel) gitViewerLabel.textContent = GourdI18n.t('git.change_detail');
        if (gitViewerFile) gitViewerFile.textContent = path;

        // 判断是否是目录（以 / 结尾）
        var isDir = path.endsWith('/');

        if (isDir) {
            // 目录：显示提示信息，不调用 diff 接口
            showViewerMsg(path + '\n' + GourdI18n.t('git.no_diff_dir'));
            renderViewerActions(path, status);
            return;
        }

        showViewerMsg(GourdI18n.t('git.loading'));

        // Monaco DiffEditor 需要修改前后的完整内容（而非 unified diff 文本）：
        // - 旧版：/web/chat/git/file-content?ref=HEAD（git show HEAD:path；新文件/无 HEAD 时为空）
        // - 新版：/web/chat/filer/read（工作区当前内容）
        window.__monacoLoad(function () {
            if (viewerStale(gen)) return;
            var monaco = window.__monacoGet && window.__monacoGet();
            if (!monaco) { showViewerMsg(GourdI18n.t('code.editor_not_loaded'), true); return; }

            var oldP = Promise.resolve('');
            if (status !== '?') {
                oldP = fetch('/web/chat/git/file-content?path=' + encodeURIComponent(path) + '&ref=HEAD' + gitRootQ())
                    .then(function(r) { return r.json(); })
                    .then(function(res) {
                        if (res && res.code === 200 && res.data && typeof res.data.content === 'string') return res.data.content;
                        return '';  // 新文件 / HEAD 不存在 → 旧版为空
                    })
                    .catch(function() { return ''; });
            }
            // 新版内容：优先读工作区；删除类型（暂存删除 D  或工作区删除  D）文件已不在磁盘，
            // filer/read 必然 404（旧版走 unified diff 能看到整文件删除，此处必须等价恢复，否则误报"无法读取"）
            var newP;
            if (type === 'D') {
                newP = Promise.resolve('');
            } else {
                // code 模式必须携带 root（当前项目根），否则后端回退到启动工作区解析路径 → 404
                newP = fetch('/web/chat/filer/read?path=' + encodeURIComponent(path) + gitRootQ())
                    .then(function(r) { return r.json(); })
                    .then(function(res) {
                        if (res && res.code === 200 && res.data && typeof res.data.content === 'string') return res.data.content;
                        if (res && res.code === 413) return { tooLarge: res.description || '' };
                        throw new Error('filer read failed');
                    })
                    .catch(function() { return null; });
            }

            Promise.all([oldP, newP]).then(function(parts) {
                if (viewerStale(gen)) return;
                var oldText = parts[0] || '';
                var newText = parts[1];
                if (newText === null) { showViewerMsg(GourdI18n.t('git.cannot_read'), true); return; }
                if (newText && newText.tooLarge !== undefined) {
                    showViewerMsg(newText.tooLarge || GourdI18n.t('git.cannot_read'), true);
                    return;
                }
                renderViewerDiffMonaco(path, oldText, newText);
            });
        });

        renderViewerActions(path, status);
    }

    // ---- Diff Viewer：渲染操作按钮（添加到Git / 移出暂存）----
    function renderViewerActions(path, status) {
        // 移除旧的操作栏（如有）
        var oldActions = gitDiffViewer.querySelector('.git-viewer-actions');
        if (oldActions) oldActions.remove();

        if (status !== '?' && status !== 'S') return; // 只有未跟踪和已暂存需要操作按钮

        var actionBar = document.createElement('div');
        actionBar.className = 'git-viewer-actions';

        if (status === '?') {
            // 未跟踪 -> 提供 "添加到 Git" 按钮
            var addBtn = document.createElement('button');
            addBtn.className = 'git-action-btn git-action-add';
            addBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg> ' + GourdI18n.t('git.add_to_git');
            addBtn.addEventListener('click', function() {
                addBtn.disabled = true;
                addBtn.textContent = GourdI18n.t('git.adding');
                fetch('/web/chat/git/stage', {
                    method: 'POST',
                    /* body 里的 root 代理看不到（分流只认 header/query 的 cwd）：远端
                       仓库的写操作必须经 X-Session-Cwd 声明归属，否则打到本地后端 */
                    headers: { 'Content-Type': 'application/json', 'X-Session-Cwd': encodeSessionCwdHeader(gitRoot()) },
                    body: JSON.stringify({ path: path, root: gitRoot() })
                })
                .then(function(r) { return r.json(); })
                .then(function(res) {
                    if (res && res.code === 200) {
                        loadGitStatus();
                        closeDiffViewer();
                    } else {
                        layAlert(GourdI18n.t('git.op_failed', (res && res.data && res.data.message) || GourdI18n.t('git.unknown_error')));
                    }
                })
                .catch(function(e) {
                    layAlert(GourdI18n.t('git.op_failed', e.message));
                    addBtn.disabled = false;
                });
            });
            actionBar.appendChild(addBtn);
        }

        if (status === 'S') {
            // 已暂存 -> 提供 "移出暂存" 按钮
            var unstageBtn = document.createElement('button');
            unstageBtn.className = 'git-action-btn git-action-unstage';
            unstageBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="5" y1="12" x2="19" y2="12"/></svg> ' + GourdI18n.t('git.unstage_from_git');
            unstageBtn.addEventListener('click', function() {
                unstageBtn.disabled = true;
                unstageBtn.textContent = GourdI18n.t('git.unstaging');
                fetch('/web/chat/git/unstage', {
                    method: 'POST',
                    /* 同 stage：远端仓库写操作经 X-Session-Cwd 分流 */
                    headers: { 'Content-Type': 'application/json', 'X-Session-Cwd': encodeSessionCwdHeader(gitRoot()) },
                    body: JSON.stringify({ path: path, root: gitRoot() })
                })
                .then(function(r) { return r.json(); })
                .then(function(res) {
                    if (res && res.code === 200) {
                        loadGitStatus();
                        closeDiffViewer();
                    } else {
                        layAlert(GourdI18n.t('git.op_failed', (res && res.data && res.data.message) || GourdI18n.t('git.unknown_error')));
                        unstageBtn.disabled = false;
                        unstageBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="5" y1="12" x2="19" y2="12"/></svg> ' + GourdI18n.t('git.unstage_from_git');
                    }
                })
                .catch(function(e) {
                    layAlert(GourdI18n.t('git.op_failed', e.message));
                    unstageBtn.disabled = false;
                    unstageBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="5" y1="12" x2="19" y2="12"/></svg> ' + GourdI18n.t('git.unstage_from_git');
                });
            });
            actionBar.appendChild(unstageBtn);
        }

        // 插入到 header 后面、content 前面
        var content = gitDiffViewer.querySelector('.git-viewer-content');
        if (content) {
            gitDiffViewer.insertBefore(actionBar, content);
        }
    }

    // ---- Diff Viewer：Monaco DiffEditor 渲染（左右并排 + 行内 diff + 折叠，替代手写 unified diff 解析）----
    // 输入为修改前后两份完整内容（openDiffViewer 经 file-content + filer/read 取得）。
    function openSnapshotDiffViewer(path, beforeText, afterText) {
        if (!gitDiffViewer) return;
        viewerMode = 'diff';
        var gen = beginViewerRequest();
        releaseFileViewerModel();
        showViewer();
        if (gitViewerLabel) gitViewerLabel.textContent = GourdI18n.t('git.change_detail');
        if (gitViewerFile) gitViewerFile.textContent = path || '';
        var oldActions = gitDiffViewer.querySelector('.git-viewer-actions');
        if (oldActions) oldActions.remove();
        showViewerMsg(GourdI18n.t('git.loading'));
        window.__monacoLoad(function () {
            if (viewerStale(gen)) return;
            var monaco = window.__monacoGet && window.__monacoGet();
            if (!monaco) { showViewerMsg(GourdI18n.t('code.editor_not_loaded'), true); return; }
            renderViewerDiffMonaco(path, beforeText || '', afterText || '');
        });
    }

    function openUnifiedDiffViewer(path, diffText) {
        if (!gitDiffViewer) return;
        viewerMode = 'diff';
        beginViewerRequest();
        // 纯文本提示态：两套 model 都不再需要，立即释放，避免旧大文件常驻到关闭为止。
        releaseFileViewerModel();
        releaseDiffViewerModels();
        showViewer();
        if (gitViewerLabel) gitViewerLabel.textContent = GourdI18n.t('git.change_detail');
        if (gitViewerFile) gitViewerFile.textContent = path || '';
        var oldActions = gitDiffViewer.querySelector('.git-viewer-actions');
        if (oldActions) oldActions.remove();
        showViewerMsg(diffText || GourdI18n.t('git.no_diff'));
    }

    function renderViewerDiffMonaco(path, oldText, newText) {
        var monaco = window.__monacoGet && window.__monacoGet();
        if (!monaco) return;
        var info = (typeof window.__monacoGuessLang === 'function') ? window.__monacoGuessLang(path) : { langId: 'plaintext', label: '' };
        var large = ((oldText || '').length + (newText || '').length) > VIEWER_LARGE_LIMIT;
        var langId = large ? 'plaintext' : info.langId;

        var de = ensureDiffEditor();
        if (!de) return;
        // 替换 model（旧 model dispose 释放内存）
        releaseDiffViewerModels();
        var origUri = monaco.Uri.parse('inmemory://gwork-diff-original/' + encodeURI(path || 'file'));
        var modUri = monaco.Uri.parse('inmemory://gwork-diff-modified/' + encodeURI(path || 'file'));
        viewerDiffModels = {
            original: monaco.editor.createModel(oldText || '', langId, origUri),
            modified: monaco.editor.createModel(newText || '', langId, modUri)
        };
        // 大文件：plaintext 只减少高亮开销，diff 计算本身仍是主线程同步工作，
        // 必须同时给出计算预算并关掉行内精细 diff，否则「审查」点下去就是长时间白屏卡死。
        de.updateOptions({
            maxComputationTime: large ? VIEWER_DIFF_BUDGET_MS : 0,
            maxFileSize: 0,
            renderIndicators: !large,
            renderOverviewRuler: !large
        });
        de.setModel({ original: viewerDiffModels.original, modified: viewerDiffModels.modified });

        if (gitViewerInfoBar) gitViewerInfoBar.style.display = 'none';
        if (gitViewerMsg) gitViewerMsg.style.display = 'none';
        clearArtifactPreview();
        if (gitViewerFileHost) gitViewerFileHost.style.display = 'none';
        if (gitViewerDiffHost) gitViewerDiffHost.style.display = 'block';
        de.layout();
    }

    // ---- Diff Viewer：关闭，恢复原始视图 ----
    function closeDiffViewer() {
        if (!gitDiffViewer) return;
        stopChatReviewResize();
        gitDiffViewer.style.display = 'none';
        diffViewerActive = false;

        // 清理操作栏
        var oldActions = gitDiffViewer.querySelector('.git-viewer-actions');
        if (oldActions) oldActions.remove();

        // 关闭即作废所有在途异步回调（Monaco 加载、内容 fetch），否则它们回来还会建 model
        beginViewerRequest();

        // 释放 Monaco model（大文件内存及时回收）
        releaseFileViewerModel();
        releaseDiffViewerModels();

        /* 卸载预览宿主：iframe 里的动画/音视频必须随关闭停掉，否则关掉查看器后台还在跑 */
        clearArtifactPreview();

        // 解除对编辑器列的接管（code 模式下让 #codeEditorPane 重新显示）
        try { document.body.classList.remove('viewer-open'); } catch (e) {}

        // 解除对聊天区的接管（chat 模式并排分栏态）
        try { document.body.classList.remove('chat-review-open'); } catch (e) {}

        // 关键：必须先清除两个视图的内联 display 样式
        // 因为 chatView 的可见性由 CSS .active 类控制（.chat-view.active { display: flex }）
        // 如果残留 style="display:none"，会覆盖 CSS 类规则，导致视图空白
        if (chatView) chatView.style.display = '';
        if (welcomeView) welcomeView.style.display = '';

        // code 模式：中间编辑器列的三态（欢迎/空态/编辑器/审查占位）由 refreshCenterPane 统一恢复
        if (window.appMode === 'code' && typeof window.refreshCenterPane === 'function') {
            window.refreshCenterPane();
            return;
        }

        // chat 模式：根据当前视图恢复正确的可见性
        // chatView 可见性由 .active 类控制（CSS 规则），无需额外操作
        // welcomeView 仅在非聊天模式下可见
        if (chatView && chatView.classList.contains('active')) {
            welcomeView.style.display = 'none';
        }
    }

    if (gitViewerClose) {
        gitViewerClose.addEventListener('click', closeDiffViewer);
    }

    // ESC 关闭 diff viewer（仅审查接管态：chat 模式并排分栏时不枪 Escape——聊天区自己也在用）
    document.addEventListener('keydown', function(e) {
        if (e.key === 'Escape' && diffViewerActive && !document.body.classList.contains('chat-review-open')) {
            closeDiffViewer();
        }
    });
    // ---- AI 生成变更摘要（专用 HTTP 接口）----
    var gitSummaryBtn = document.getElementById('gitSummaryBtn');
    var isGeneratingSummary = false;

    if (gitSummaryBtn) {
        gitSummaryBtn.addEventListener('click', function() {
            if (isGeneratingSummary) return;

            var files = getSelectedFiles();
            if (files.length === 0) {
                if (typeof showToast === 'function') showToast(GourdI18n.t('git.check_at_least_one'), 'error');
                else layAlert(GourdI18n.t('git.check_at_least_one'));
                return;
            }

            isGeneratingSummary = true;
            gitSummaryBtn.disabled = true;
            gitSummaryBtn.classList.add('loading');
            gitSummaryBtn.innerHTML = GourdI18n.t('git.generating');
            if (gitCommitMsg) gitCommitMsg.value = '';

            // 获取当前会话的 sessionId
            var currentSessionId = (typeof activeSessionId !== 'undefined') ? activeSessionId : '';

            fetch('/web/chat/git/summary', {
                method: 'POST',
                /* 表单 body 的 root 代理同样看不到：补 X-Session-Cwd 分流（远端仓库） */
                headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Session-Cwd': encodeSessionCwdHeader(gitRoot()) },
                body: 'sessionId=' + encodeURIComponent(currentSessionId)
                    + '&paths=' + encodeURIComponent(JSON.stringify(files))
                    + (gitRoot() ? '&root=' + encodeURIComponent(gitRoot()) : '')
            })
            .then(function(r) { return r.json(); })
            .then(function(res) {
                if (res && res.code === 200 && res.data) {
                    var summary = res.data.summary || '';
                if (gitCommitMsg) {
                    gitCommitMsg.value = summary;
                    if (!gitCommitMsg._manualH) {
                        gitCommitMsg.style.height = 'auto';
                        gitCommitMsg.style.height = Math.min(gitCommitMsg.scrollHeight, 80) + 'px';
                    }
                }
                } else {
                    var errMsg = (res && res.description) || GourdI18n.t('git.unknown_error');
                    if (typeof showToast === 'function') showToast(GourdI18n.t('git.summary_failed', errMsg), 'error');
                    else layAlert(GourdI18n.t('git.summary_failed', errMsg));
                }
            })
            .catch(function(e) {
                if (typeof showToast === 'function') showToast(GourdI18n.t('git.summary_failed', e.message), 'error');
                else layAlert(GourdI18n.t('git.summary_failed', e.message));
            })
            .finally(function() {
                isGeneratingSummary = false;
                if (gitSummaryBtn) {
                    gitSummaryBtn.disabled = false;
                    gitSummaryBtn.classList.remove('loading');
                    gitSummaryBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 4V2"/><path d="M15 16v-2"/><path d="M8 9h2"/><path d="M20 9h2"/><path d="M17.8 11.8L19 13"/><path d="M15 9h.01"/><path d="M17.8 6.2L19 5"/><path d="m3 21 9-9"/><path d="M12.2 6.2L11 5"/></svg> ' + GourdI18n.t('git.gen_summary');
                }
            });
        });
    }

    // ---- Git 提交（精确文件列表）----
    var isCommitting = false;
    if (gitCommitBtn) {
        gitCommitBtn.addEventListener('click', function() {
            if (isCommitting) return;
            var msg = (gitCommitMsg && gitCommitMsg.value.trim()) || '';
            if (!msg) {
                gitCommitMsg && gitCommitMsg.focus();
                gitCommitMsg && gitCommitMsg.classList.add('shake');
                var origPH = gitCommitMsg.placeholder;
                gitCommitMsg.placeholder = GourdI18n.t('git.input_commit_msg');
                setTimeout(function() {
                    gitCommitMsg && gitCommitMsg.classList.remove('shake');
                    gitCommitMsg.placeholder = origPH;
                }, 1200);
                return;
            }
            var files = getSelectedFiles();
            if (files.length === 0) {
                if (typeof showToast === 'function') showToast(GourdI18n.t('git.check_at_least_one'), 'error');
                return;
            }

            isCommitting = true;
            gitCommitBtn.disabled = true;
            gitCommitBtn.innerHTML = '<span style="opacity:0.7">' + GourdI18n.t('git.committing') + '</span>';

            fetch('/web/chat/git/commit', {
                method: 'POST',
                /* 提交是最高危写操作：远端仓库必须经 X-Session-Cwd 分流（body root
                   代理不可见，打错机器就是把代码提交到错误的仓库） */
                headers: { 'Content-Type': 'application/json', 'X-Session-Cwd': encodeSessionCwdHeader(gitRoot()) },
                body: JSON.stringify({ message: msg, files: files, root: gitRoot() })
            })
                .then(function(r) { return r.json(); })
                .then(function(res) {
                    if (res && res.code === 200) {
            if (gitCommitMsg) {
                gitCommitMsg.value = '';
                gitCommitMsg.style.height = (gitCommitMsg._manualH ? gitCommitMsg._manualH : 30) + 'px';
                        }
                        loadGitStatus();
                        // 提交成功，不显示提示
                    } else {
                        layAlert(GourdI18n.t('git.commit_failed', (res && res.data && res.data.message) || GourdI18n.t('git.unknown_error')));
                    }
                })
                .catch(function(e) {
                    layAlert(GourdI18n.t('git.commit_failed', e.message));
                })
                .finally(function() {
                    isCommitting = false;
                    gitCommitBtn.disabled = false;
                    gitCommitBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg> ' + GourdI18n.t('git.commit');
                });
        });

        // Enter 键提交
        if (gitCommitMsg) {
            gitCommitMsg.addEventListener('keydown', function(e) {
                if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                    e.preventDefault();
                    gitCommitBtn.click();
                }
            });
            // textarea 自动增高（最多4行）；手动拖拽过高度后保持手动值（超出滚动）
            gitCommitMsg.addEventListener('input', function() {
                if (this._manualH) return;
                this.style.height = 'auto';
                this.style.height = Math.min(this.scrollHeight, 80) + 'px';
            });
            // 复用对话输入框的顶部拖拽条：拖拽调整高度，双击恢复自动
            if (gitCommitBar && typeof window.initInputResizeHandle === 'function') {
                window.initInputResizeHandle(gitCommitBar.querySelector('.input-resize-handle'), gitCommitMsg);
            }
        }
    }

    // ---- 初始化 Git 仓库 ----
    if (gitInitBtn) {
        gitInitBtn.addEventListener('click', function() {
            if (isInitializing) return;
            isInitializing = true;
            gitInitBtn.disabled = true;
            gitInitBtn.textContent = GourdI18n.t('git.initializing');

            var doCommit = gitInitCommit && gitInitCommit.checked;
            /* git init：query 已带 root=（代理可读，按 by_cwd 分流），无需额外头 */
            fetch('/web/chat/git/init?initialCommit=' + (doCommit ? 'true' : 'false') + gitRootQ(), { method: 'POST' })
                .then(function(r) { return r.json(); })
                .then(function(res) {
                    if (res && res.code === 200) {
                        loadGitStatus();
                    } else {
                        layAlert(GourdI18n.t('git.init_failed', (res && res.data && res.data.message) || GourdI18n.t('git.unknown_error')));
                        gitInitBtn.disabled = false;
                        gitInitBtn.innerHTML =
                            '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg> ' + GourdI18n.t('git.init_repo');
                    }
                })
                .catch(function(e) {
                    layAlert(GourdI18n.t('git.init_failed', e.message));
                    gitInitBtn.disabled = false;
                    gitInitBtn.innerHTML =
                        '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg> ' + GourdI18n.t('git.init_repo');
                })
                .finally(function() {
                    isInitializing = false;
                });
        });
    }

    // ---- Badge 更新 ----
    function updateBadge(count) {
        gitBadges.forEach(function (b) {
            if (count > 0) {
                b.textContent = count > 99 ? '99+' : count;
                b.style.display = 'inline';
            } else {
                b.style.display = 'none';
            }
        });
    }

    // ---- WebSocket 联动：文件变更时刷新 git status ----
    var origOnFilerChange = window.onFilerChange;
    window.onFilerChange = function(chunk) {
        if (origOnFilerChange) origOnFilerChange(chunk);

        // 如果当前在 Git 视图上且面板可见，debounce 后刷新
        if (window.filerView === 'gitdiff' && gitDiffPanel && gitDiffPanel.style.display !== 'none') {
            clearTimeout(window._gitDiffRefreshTimer);
            window._gitDiffRefreshTimer = setTimeout(loadGitStatus, 1500);
        } else {
            // 不在 Git 视图上，后台静默刷新 badge
            clearTimeout(window._gitBadgeRefreshTimer);
            window._gitBadgeRefreshTimer = setTimeout(loadGitStatus, 2000);
        }
    };

    // ---- 工具函数 ----
    function escapeHtml(str) {
        var div = document.createElement('div');
        div.appendChild(document.createTextNode(str));
        return div.innerHTML;
    }

    // ---- 初始化 ----
    loadGitStatus();
    // 每 60 秒兜底刷新。原先无条件常驻：窗口收入托盘后仍周期性唤醒渲染进程并发起后端请求。
    // 现改为：不可见时停表，恢复可见时先立即补一次（避免展示陈旧状态）再重开周期。
    var gitPollTimer = null;
    function startGitPoll() { if (!gitPollTimer) gitPollTimer = setInterval(loadGitStatus, 60000); }
    function stopGitPoll() { if (gitPollTimer) { clearInterval(gitPollTimer); gitPollTimer = null; } }
    document.addEventListener('visibilitychange', function () {
        if (document.hidden) { stopGitPoll(); return; }
        loadGitStatus();
        startGitPoll();
    });
    if (!document.hidden) startGitPoll();

    // ---- 轮变更列表模式：变更卡片头部「审查」入口，列该轮变更文件，点行切 Monaco 详情 ----
    var runListContext = null; // { sess, runId, summary }
    var RUN_KIND_BY_CHANGE_TYPE = { ADDED: 'A', MODIFIED: 'M', DELETED: 'D' };
    function runKindOf(file) {
        return RUN_KIND_BY_CHANGE_TYPE[String((file && file.changeType) || '').toUpperCase()] || 'M';
    }
    function runStatHtml(file) {
        var add = Number(file && file.additions), del = Number(file && file.deletions);
        add = isFinite(add) && add > 0 ? add : 0;
        del = isFinite(del) && del > 0 ? del : 0;
        if (!add && !del) return '';
        return '<span class="tool-diff-stat"><span class="add">+' + add + '</span><span class="del">-' + del + '</span></span>';
    }
    function clearViewerActions() {
        var old = gitDiffViewer ? gitDiffViewer.querySelector('.git-viewer-actions') : null;
        if (old) old.remove();
    }
    function renderRunList() {
        if (!runListContext || !gitViewerMsg) return;
        var files = Array.isArray(runListContext.summary.files) ? runListContext.summary.files : [];
        var html = '<div class="run-changes-list"><div class="run-changes-list-head">'
            + escapeHtml(GourdI18n.t('file_changes.run_list_title')) + '</div>';
        files.forEach(function (file, idx) {
            var kind = runKindOf(file);
            html += '<div class="file-change-row run-changes-row" data-idx="' + idx + '">'
                + '<div class="file-change-main"><span class="file-change-kind kind-' + kind + '">' + kind + '</span>'
                + '<span class="file-change-path">' + escapeHtml(file.path || '') + '</span>'
                + runStatHtml(file) + '</div></div>';
        });
        html += '</div>';
        clearViewerActions();
        gitViewerMsg.innerHTML = html;
        gitViewerMsg.style.display = 'block';
        if (gitViewerInfoBar) gitViewerInfoBar.style.display = 'none';
        if (gitViewerFileHost) gitViewerFileHost.style.display = 'none';
        if (gitViewerDiffHost) gitViewerDiffHost.style.display = 'none';
        /* 【code review 补漏】轮文件列表也是查看器的一个渲染态：漏清预览宿主会让
           上一次预览的 iframe 叠在列表上（动画还在跑、盖住列表）。四宿主必须两两互斥。 */
        clearArtifactPreview();
    }
    function showRunListBackAction() {
        clearViewerActions();
        var actionBar = document.createElement('div');
        actionBar.className = 'git-viewer-actions';
        var backBtn = document.createElement('button');
        backBtn.className = 'git-action-btn';
        backBtn.textContent = GourdI18n.t('file_changes.back_to_list');
        backBtn.addEventListener('click', function () {
            viewerMode = 'run';
            if (gitViewerLabel) gitViewerLabel.textContent = GourdI18n.t('file_changes.run_list_title');
            releaseDiffViewerModels();
            releaseFileViewerModel();
            renderRunList();
        });
        actionBar.appendChild(backBtn);
        var content = gitDiffViewer.querySelector('.git-viewer-content');
        if (content) gitDiffViewer.insertBefore(actionBar, content);
    }
    /* Monaco 详情打开后由 reviewFileChange 的 onOpened 回调挂返回按钮（仅列表入口传） */
    if (gitViewerMsg) {
        gitViewerMsg.addEventListener('click', function (event) {
            var target = event.target;
            var row = (target && typeof target.closest === 'function') ? target.closest('.run-changes-row') : null;
            if (!row || !runListContext) return;
            var files = runListContext.summary.files || [];
            var file = files[Number(row.getAttribute('data-idx'))];
            if (!file) return;
            if (typeof window.reviewFileChange === 'function') {
                window.reviewFileChange(runListContext.sess, runListContext.runId, file, null, showRunListBackAction);
            }
        });
    }
    function openRunChangesViewer(sess, runId) {
        if (!gitDiffViewer) return;
        viewerMode = 'run';
        showViewer();
        if (gitViewerLabel) gitViewerLabel.textContent = GourdI18n.t('file_changes.run_list_title');
        if (gitViewerFile) gitViewerFile.textContent = '';
        showViewerMsg(GourdI18n.t('git.loading'));
        var url = '/web/chat/changes/run?sessionId=' + encodeURIComponent(sess.sessionId)
            + '&runId=' + encodeURIComponent(runId)
            + (sess.projectRoot ? '&root=' + encodeURIComponent(sess.projectRoot) : '');
        fetch(url).then(function (response) { return response.json().catch(function () { return null; }); })
            .then(function (result) {
                if (viewerMode !== 'run') return;
                var data = result && result.data;
                var summary = (data && data.summary) || data;
                if (!result || (result.code != null && result.code !== 200)
                    || !summary || !Array.isArray(summary.files) || !summary.files.length) {
                    runListContext = null;
                    showViewerMsg(GourdI18n.t('git.no_diff'));
                    return;
                }
                runListContext = { sess: sess, runId: String(runId), summary: summary };
                renderRunList();
            })
            .catch(function () {
                if (viewerMode === 'run') { runListContext = null; showViewerMsg(GourdI18n.t('git.no_diff')); }
            });
    }

    /* ====================================================================
       产物预览（内容区渲染）：HTML 动画 / 图片 / PDF / 音视频
       --------------------------------------------------------------------
       【为什么需要】产物卡片（app-file-changes.js）此前只有「审查」= Monaco 源码
       diff 与「打开」= Monaco 源码，AI 写出的 .html/.png 在界面上没有任何一条路能
       直接看到渲染结果。Codex / WorkBuddy 都是在内容区直接展示，这里对齐。

       【契约：filer/raw 返回 JSON 而非字节流】Rust 内核（core/src/server/filer_api.rs
       的 `raw`）返回 `{"code":200,"data":{"mime","dataUrl","size"}}`，dataUrl 是
       base64。实测 127.0.0.1 内核确认。因此预览一律用 fetch 取 JSON 再用 dataUrl
       渲染，绝不把该 URL 直接塞给 <img>/<iframe> 的 src（那会拿到 JSON → 解码失败）。

       【root 透传】产物 path 是【会话工作区根】的相对路径，与 openFileViewer 同纪律：
       会话根 ≠ 当前项目根时不传 root 必然 404。rootOverride 优先，缺省用 gitRoot()。

       【HTML 走 srcdoc 而非 URL】AI 产出的 html 常引用同目录相对资源（./x.js、./x.png），
       内核没有按路径服务静态资源的端点，走 srcdoc 至少内联脚本/样式/SVG 动画能跑起来。
       srcdoc + sandbox="allow-scripts"（无 allow-same-origin）= 不透明 origin：脚本可执行，
       但拿不到宿主 cookie/storage/Tauri IPC。tauri.conf 的 frame-src 已放行。

       【代次纪律】内容为异步 fetch，回调返回时用户可能已切到别的文件或关掉查看器，
       所有回调必须先 viewerStale(gen) 校验，否则慢响应会把新内容顶掉。 */
    /* 【扩展名表必须 ⊆ 内核 mime_of 覆盖集】dataUrl 的 mime 由内核 filer::mime_of
       决定（core/src/filer.rs），它不认的扩展名一律回落到 application/octet-stream，
       那样 <img>/<audio> 拿到 data:application/octet-stream 必然解码失败 → 静默白屏。
       故 avif/ogg/m4a/aac/flac 这类「浏览器支持但内核不认」的扩展名**不能**进表：
       不给按钮优于给一个必然报错的按钮。回归测试锁住这一子集关系。 */
    var ARTIFACT_PREVIEW_KINDS = {
        image: { png: 1, jpg: 1, jpeg: 1, gif: 1, webp: 1, bmp: 1, ico: 1, svg: 1 },
        pdf: { pdf: 1 },
        audio: { mp3: 1, wav: 1 },
        video: { mp4: 1, webm: 1 },
        /* html 不走 filer/raw（走 filer/read 取文本 → srcdoc），故不受 mime_of 限制 */
        html: { html: 1, htm: 1, xhtml: 1 }
    };
    function artifactPreviewKind(name) {
        var ext = String(name || '').toLowerCase().split('.').pop();
        for (var k in ARTIFACT_PREVIEW_KINDS) {
            if (ARTIFACT_PREVIEW_KINDS[k][ext]) return k;
        }
        return null;
    }
    /* 供卡片行判断「这一行能不能预览」，避免渲染一个点了必然报错的按钮 */
    window.artifactPreviewKind = artifactPreviewKind;

    /* URL 统一过 __gworkApiUrl（与 app-code.js 的 rawUrl 同纪律）：虽然 kernel-bridge
       已 patch window.fetch 兜底，但显式过 bridge 才是本 codebase 的统一口径 ——
       一旦有人把这里的 URL 改去喂 <img src>/<a href>（不经 fetch），裸相对路径会落到
       桌面壳 tauri.localhost 的 SPA fallback，拿回 200 + index.html 静默失效。 */
    function apiUrl(url) {
        return (typeof window.__gworkApiUrl === 'function') ? window.__gworkApiUrl(url) : url;
    }
    function artifactRawUrl(path, rootOverride) {
        var root = rootOverride || gitRoot();
        return apiUrl('/web/chat/filer/raw?path=' + encodeURIComponent(path)
            + (root ? '&root=' + encodeURIComponent(root) : '')
            + '&_t=' + Date.now());
    }
    function artifactReadUrl(path, rootOverride) {
        var root = rootOverride || gitRoot();
        return apiUrl('/web/chat/filer/read?path=' + encodeURIComponent(path)
            + (root ? '&root=' + encodeURIComponent(root) : ''));
    }

    /* 渲染占位/错误：与 Monaco 宿主互斥 */
    function showPreviewMsg(text, isError) {
        if (!gitViewerPreviewHost) return;
        gitViewerPreviewHost.innerHTML = '<div class="git-viewer-preview-msg"'
            + (isError ? ' style="color:var(--color-danger)"' : '') + '>' + escapeHtml(text) + '</div>';
        gitViewerPreviewHost.style.display = 'flex';
        if (gitViewerMsg) gitViewerMsg.style.display = 'none';
        if (gitViewerInfoBar) gitViewerInfoBar.style.display = 'none';
        if (gitViewerFileHost) gitViewerFileHost.style.display = 'none';
        if (gitViewerDiffHost) gitViewerDiffHost.style.display = 'none';
    }

    /* 【注入面收口】dataUrl 来自内核 JSON，原本拼进 innerHTML 的 src="..." 字符串：
       只要内核（或被复用的其他端点）返回含 `"` 的值就能截断属性、逃逸出 src 注入任意
       属性/标签。当前内核只回 base64（安全），但这是「单点依赖上游白名单」的写法。
       改为：① 白名单校验 dataUrl 前缀（只认 data:<image|audio|video|application/pdf>）；
       ② 一律 createElement + src 属性赋值，值永远不参与 HTML 解析。 */
    var SAFE_DATA_URL_RE = /^data:(?:image\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+|application\/pdf);base64,[A-Za-z0-9+/=]*$/i;
    function isSafeDataUrl(value) {
        return typeof value === 'string' && value.length > 0 && SAFE_DATA_URL_RE.test(value);
    }

    /* 渲染具体内容。dataUrl 来自 filer/raw；html 文本来自 filer/read。 */
    function renderArtifactPreview(kind, payload, name, gen) {
        if (!gitViewerPreviewHost) return;
        /* 非 html 一律先过 dataUrl 白名单，不合格直接报错（不渲染半个元素） */
        if (kind !== 'html' && !isSafeDataUrl(payload)) {
            showPreviewMsg(GourdI18n.t('code.preview_load_failed'), true);
            return;
        }
        var stage = document.createElement('div');
        stage.className = 'git-viewer-preview-stage';
        var media = null;
        if (kind === 'image') {
            media = document.createElement('img');
            media.className = 'git-viewer-preview-img';
        } else if (kind === 'pdf') {
            media = document.createElement('iframe');
            media.className = 'git-viewer-preview-frame';
        } else if (kind === 'audio') {
            media = document.createElement('audio');
            media.className = 'git-viewer-preview-media';
            media.setAttribute('controls', '');
        } else if (kind === 'video') {
            media = document.createElement('video');
            media.className = 'git-viewer-preview-media';
            media.setAttribute('controls', '');
        } else if (kind === 'html') {
            media = document.createElement('iframe');
            media.className = 'git-viewer-preview-frame';
            media.setAttribute('sandbox', 'allow-scripts');
        } else {
            showPreviewMsg(GourdI18n.t('file_changes.preview_unsupported'), true);
            return;
        }
        /* 属性赋值：值不参与 HTML 解析，含 `"`/`<`/`>` 都不会逃逸。
           【2026-12-10 外链修复】html 预览必须先过 frame-link-guard：预览页里的链接点击
           只会让 iframe 自己导航（父文档的外链守卫看不到 iframe 内部），且 sandbox 无
           allow-popups、window.open 被拦死 → 用户报障的「在应用内打开、界面被遮挡且退不
           出去」。install() 往 srcdoc 注入拦截脚本并把外链转交父窗口 → 系统浏览器。 */
        if (kind === 'html') {
            var guard = window.GourdFrameLinkGuard;
            if (guard && typeof guard.install === 'function') payload = guard.install(media, payload);
            media.srcdoc = payload;
        } else media.src = payload;
        media.setAttribute('title', name || '');
        if (kind === 'image') media.setAttribute('alt', name || '');
        stage.appendChild(media);

        gitViewerPreviewHost.innerHTML = '';
        gitViewerPreviewHost.appendChild(stage);
        gitViewerPreviewHost.style.display = 'flex';
        if (gitViewerMsg) gitViewerMsg.style.display = 'none';
        if (gitViewerInfoBar) gitViewerInfoBar.style.display = 'none';
        if (gitViewerFileHost) gitViewerFileHost.style.display = 'none';
        if (gitViewerDiffHost) gitViewerDiffHost.style.display = 'none';

        /* 媒体加载失败（dataUrl 损坏/类型不匹配）：降级成显式错误而非静默空白。
           必须过代次门禁：否则慢失败会覆盖用户后来切到的 Monaco 内容。 */
        media.addEventListener('error', function () {
            if (gen && viewerStale(gen)) return;
            showPreviewMsg(GourdI18n.t('code.preview_load_failed'), true);
        });
    }

    /* 入口：path=相对会话根的路径，name=文件名，rootOverride=会话工作区根。
       onOpened 在内容落位后回调（轮文件列表入口用它挂「返回列表」）。
       onFailed 在取数失败时回调：消息链接的本地产物折不成相对路径或 filer 404
       时，调用方用它打开所在文件夹。壳层拒绝 file: 交给系统，所以这里不拼 file URL。 */
    function openArtifactPreview(path, name, rootOverride, onOpened, onFailed) {
        /* 返回 false = 预览宿主根本没接上（片段未注入），调用方必须继续走回退，
           不能当成「已处理」——否则消息链接点了静默无反应。 */
        if (!gitDiffViewer || !gitViewerPreviewHost) return false;
        var fileName = name || String(path || '').split(/[\\/]/).pop();
        var kind = artifactPreviewKind(fileName);
        viewerMode = 'preview';
        var gen = beginViewerRequest();
        /* 预览与 Monaco 互斥：两个 model 都释放，避免旧大文件常驻 */
        releaseFileViewerModel();
        releaseDiffViewerModels();
        clearViewerActions();
        clearArtifactPreview();
        showViewer();
        if (gitViewerLabel) gitViewerLabel.textContent = GourdI18n.t('file_changes.preview');
        if (gitViewerFile) gitViewerFile.textContent = path || '';
        if (!kind) { failPreview(GourdI18n.t('file_changes.preview_unsupported'), onFailed); return; }
        showPreviewMsg(GourdI18n.t('git.loading'));

        /* html 走 filer/read 取文本（要 srcdoc）；其余走 filer/raw 取 dataUrl */
        var url = (kind === 'html') ? artifactReadUrl(path, rootOverride) : artifactRawUrl(path, rootOverride);
        fetch(url)
            .then(function (r) { return r.json(); })
            .then(function (res) {
                if (viewerStale(gen)) return;
                if (!res || res.code !== 200 || !res.data) {
                    failPreview((res && res.description) || GourdI18n.t('code.preview_load_failed'), onFailed);
                    return;
                }
                var payload;
                if (kind === 'html') {
                    payload = res.data.content || '';
                    if (!payload.trim()) { failPreview(GourdI18n.t('file_changes.preview_empty'), onFailed); return; }
                } else {
                    /* 双重校验：取数处就卡 dataUrl 白名单，不把不合格的值传下去 */
                    payload = res.data.dataUrl || '';
                    if (!isSafeDataUrl(payload)) {
                        failPreview(GourdI18n.t('code.preview_load_failed'), onFailed);
                        return;
                    }
                }
                renderArtifactPreview(kind, payload, fileName, gen);
                if (typeof onOpened === 'function') onOpened();
            })
            .catch(function () {
                if (viewerStale(gen)) return;
                failPreview(GourdI18n.t('code.preview_load_failed'), onFailed);
            });
    }
    /* 统一失败出口：渲染失败页 + 回调 onFailed。
       【为什么不能就地 return】onFailed 是消息链接的「打开所在文件夹」回退；空文件 /
       dataUrl 不合格这两条分支原本只停在失败页，回退等于没接上——用户看到的就是
       「点了链接 → 报错 → 没有任何出路」。 */
    function failPreview(text, onFailed) {
        showPreviewMsg(text, true);
        if (typeof onFailed === 'function') onFailed();
    }

    /* 消息里的网页 / 直链媒体：不经过 filer，直接在同一预览宿主打开。
       网页 iframe 不给 sandbox（第三方页面需要自己的脚本和同源能力），
       但 referrer 收紧；直链只接受 http(s)，避免 javascript:/data: 进侧栏。 */
    function isHttpUrl(value) {
        return /^https?:\/\/[^\s]+$/i.test(String(value || ''));
    }
    function openMessageWebPreview(info) {
        if (!gitDiffViewer || !gitViewerPreviewHost || !info || !isHttpUrl(info.url)) return false;
        viewerMode = 'preview';
        var gen = beginViewerRequest();
        releaseFileViewerModel();
        releaseDiffViewerModels();
        clearViewerActions();
        clearArtifactPreview();
        showViewer();
        var labelKey = info.action === 'media-card' ? 'chat.media_preview' : 'chat.web_preview';
        if (gitViewerLabel) gitViewerLabel.textContent = GourdI18n.t(labelKey);
        if (gitViewerFile) gitViewerFile.textContent = info.url;
        var stage = document.createElement('div');
        stage.className = 'git-viewer-preview-stage';
        var media;
        if (info.kind === 'video' || info.kind === 'audio') {
            media = document.createElement(info.kind);
            media.className = 'git-viewer-preview-media';
            media.setAttribute('controls', '');
            media.src = info.url;
        } else {
            media = document.createElement('iframe');
            media.className = 'git-viewer-preview-frame';
            media.setAttribute('referrerpolicy', 'no-referrer');
            media.src = info.url;
        }
        media.setAttribute('title', info.url);
        if (media.tagName === 'IFRAME') {
            /* 「在浏览器打开」常驻，不做「探测到空白才露出」：
               站点用 X-Frame-Options / CSP frame-ancestors 拒绝嵌入时，Chromium 在
               iframe 里渲染的是跨源错误页，父文档读 contentDocument 直接抛
               SecurityError（catch 里只能置 false），而 iframe 本身又不会派发
               error 事件 —— 旧实现两个探测都落空，被拒站点永远是空白且无出路。
               常驻按钮成本几乎为零，且用户随时需要它。 */
            var fallback = document.createElement('button');
            fallback.type = 'button';
            fallback.className = 'git-viewer-preview-fallback';
            fallback.textContent = GourdI18n.t('chat.open_external');
            fallback.addEventListener('click', function () {
                if (typeof window.openExternalUrl === 'function' && window.openExternalUrl(info.url)) return;
                try { window.open(info.url, '_blank', 'noopener,noreferrer'); } catch (eOpen) { /* 打不开就停在预览页 */ }
            });
            stage.appendChild(fallback);
        } else {
            /* 直链媒体加载失败（404 / 跨域不给 Range）必须显式报错，不能静默白屏。
               过代次门禁：慢失败不得盖掉用户后来切到的 Monaco 内容。 */
            media.addEventListener('error', function () {
                if (viewerStale(gen)) return;
                showPreviewMsg(GourdI18n.t('code.preview_load_failed'), true);
            });
        }
        stage.appendChild(media);
        gitViewerPreviewHost.innerHTML = '';
        gitViewerPreviewHost.appendChild(stage);
        gitViewerPreviewHost.style.display = 'flex';
        if (gitViewerMsg) gitViewerMsg.style.display = 'none';
        if (gitViewerInfoBar) gitViewerInfoBar.style.display = 'none';
        if (gitViewerFileHost) gitViewerFileHost.style.display = 'none';
        if (gitViewerDiffHost) gitViewerDiffHost.style.display = 'none';
        return true;
    }

    /* 消息链接走不通时的可见失败页（预览宿主不可用 / 路径折不回工作区 / IPC 桥缺失）。
       【为什么必须有】app-ui.js 的守卫已经 preventDefault 掉了点击，若这里再什么都不做，
       用户看到的就是「点了链接毫无反应」。全端禁 toast（2026-12-15 用户明令），
       所以唯一合规的反馈是查看器里的错误占位。 */
    function showMessageLinkError() {
        if (!gitDiffViewer || !gitViewerPreviewHost) return false;
        viewerMode = 'preview';
        beginViewerRequest();
        releaseFileViewerModel();
        releaseDiffViewerModels();
        clearViewerActions();
        showViewer();
        if (gitViewerLabel) gitViewerLabel.textContent = GourdI18n.t('chat.web_preview');
        if (gitViewerFile) gitViewerFile.textContent = '';
        showPreviewMsg(GourdI18n.t('code.preview_load_failed'), true);
        return true;
    }

    // 暴露全局（供 app-filer.js / app-message.js / app-file-changes.js 调用）
    window.loadGitStatus = loadGitStatus;
    window.openFileViewer = openFileViewer;
    window.openSnapshotDiffViewer = openSnapshotDiffViewer;
    window.openUnifiedDiffViewer = openUnifiedDiffViewer;
    window.openRunChangesViewer = openRunChangesViewer;
    window.openArtifactPreview = openArtifactPreview;
    window.openMessageWebPreview = openMessageWebPreview;
    window.showMessageLinkError = showMessageLinkError;
    window.closeDiffViewer = closeDiffViewer;
    window.guessLang = guessLang;
})();
