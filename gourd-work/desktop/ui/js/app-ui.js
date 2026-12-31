/* ===== app-ui.js ===== */
/* 界面交互：附件 + 主题 + 视图 + 语音 + 侧栏 + Markdown */
/* 依赖：app-base.js */

/* ===== Attachment Helpers ===== */
var welcomeAttachmentsWrap = $('#welcomeAttachmentsWrap');
var chatAttachmentsWrap = $('#chatAttachmentsWrap');
// 异步操作版本号：每次清空 pendingFiles 时递增，FileReader 回调中校验版本号来避免过期写入
var _pendingFilesVersion = 0;

// Get file extension from filename (for non-image files) or MIME type (for images)
function getFileExtension(file) {
    if (!file) return 'dat';
    // If it's a File/Blob object with name property, extract from name
    if (typeof file.name === 'string') {
        var parts = file.name.split('.');
        if (parts.length > 1) return parts.pop().toLowerCase();
    }
    // Fallback: try to derive from MIME type
    if (typeof file.type === 'string' && file.type) {
        return file.type.split('/').pop().split('+')[0];
    }
    return 'dat';
}

/* 生成落盘用的短唯一名：<kind>-<随机 6 位 base36>.<ext>。
   WHY 弃用「长前缀 + 13 位毫秒戳」（2026-10-15 用户反馈 pasted-image-… 又长又没意义）：
   ① 时间戳对唯一性零贡献——同毫秒并发也靠随机段区分，它只是把名字撑到 36+ 字符，
   在「来源」清单/附件瓦片里必被截断；② pasted-/attachment- 前缀无任何消费方
   （发送语义由 attachmentsType 承担），属纯噪声。random 6 位 base36 ≈ 2.2e9 组合，
   单会话 uploads 目录（几十个文件）碰撞概率可忽略。kind 仅为磁盘侧可读性保留。 */
function generateUniqueFile(originalFile, prefix) {
    if (!originalFile) return null;
    var random = Math.random().toString(36).substring(2, 8);
    var ext = getFileExtension(originalFile);
    var newName = prefix + '-' + random + '.' + ext;
    return new File([originalFile], newName, { type: originalFile.type, lastModified: Date.now() });
}

// Release large data from a file attachment object (base64 dataUrl + raw File)
// Keep only lightweight metadata (name, size, type) for display purposes
function releaseAttachmentData(item) {
    if (!item) return;
    if (item.dataUrl) { item.dataUrl = null; }
    if (item.blob) { item.blob = null; }
    if (item.file) { item.file = null; }
}

/**
 * 发送前把超过 64 KiB UTF-8 的原始输入折叠成 TXT 附件。
 * 返回 true 表示已转换；false 表示无需转换；null 表示无法转换且必须中止发送。
 */
function foldLongInputToAttachment(rawText) {
    if (!rawText || !rawText.trim()) return false;
    var blob = new Blob([rawText], { type: 'text/plain;charset=utf-8' });
    if (blob.size <= LONG_INPUT_THRESHOLD_BYTES) return false;
    if (pendingFiles.length >= MAX_ATTACHMENTS) {
        showToast(GourdI18n.t('ui.attachment_limit', MAX_ATTACHMENTS), 'error');
        return null;
    }
    var now = new Date();
    function pad(v) { return String(v).padStart(2, '0'); }
    var stamp = now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-'
        + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
    var name = 'long-input-' + stamp + '-' + Math.random().toString(36).slice(2, 8) + '.txt';
    var file = new File([blob], name, { type: 'text/plain;charset=utf-8', lastModified: Date.now() });
    pendingFiles.push({ type: 'file', name: name, size: file.size, file: file,
        attachmentsType: 'file', generatedFromInput: true });
    renderAttachments();
    showToast(GourdI18n.t('streaming.long_input_converted', [formatFileSize(file.size), name]), 'info', 5000);
    return true;
}
window.foldLongInputToAttachment = foldLongInputToAttachment;

function handlePaste(e) {
    // originalEvent 可能不存在（直接用原生 addEventListener/dispatchEvent 绑定、
    // 或未来新增非 jQuery 调用路径）；旧写法 e.originalEvent.clipboardData 会抛
    // TypeError，把整个粘贴处理中断掉。
    var clipboard = e.clipboardData || (e.originalEvent && e.originalEvent.clipboardData);
    if (!clipboard) return;

    // 收齐剪贴板里的全部文件：图片走 image 路径，其余（XLS/PDF/ZIP 等）走
    // file 路径，与 handleDrop 保持一致。旧实现只收 image/* 导致非图片文件被
    // 静默丢弃。
    var images = [];
    var otherFiles = [];
    function bucket(f) {
        if (!f) return;                            // 防御：getAsFile() 可能返回 null
        if ((f.type || '').indexOf('image/') === 0) { images.push(f); } else { otherFiles.push(f); }
    }

    var items = clipboard.items || [];
    for (var i = 0; i < items.length; i++) {
        if (items[i].kind !== 'file') continue;   // 排除 string 项（属于文本分支）
        bucket(items[i].getAsFile());
    }

    // items 一个文件都没收上来时回退到 clipboard.files：Safari 与部分旧 WebView 的
    // DataTransferItem 支持不完整（items 为空但 files 有值），只读 items 会整批吞掉
    // 用户粘贴的文件。二者同时有值时以 items 为准，避免同一文件重复入队。
    if (images.length === 0 && otherFiles.length === 0) {
        var fallback = clipboard.files || [];
        for (var j = 0; j < fallback.length; j++) bucket(fallback[j]);
    }

    var plainText = clipboard.getData('text/plain') || '';
    var htmlData = clipboard.getData('text/html');

    // 无任何文件且无格式文本 → 纯文本粘贴，不接管，交还浏览器原生行为。
    // 原生粘贴才能维护 textarea 的 undo 栈与 IME 组合输入。
    if (images.length === 0 && otherFiles.length === 0 && !htmlData) return;

    // 确定要接管后才阻止默认行为，全函数唯一一处。
    e.preventDefault();

    // 文字先落地：即便同时带文件也不能丢。
    if (plainText) insertTextAtCursor(e.target, plainText);

    if (images.length === 0 && otherFiles.length === 0) return;

    // 名额提示与拖放路径（handleDrop）保持同一口径，复用现有 i18n 键。
    if (pendingFiles.length >= MAX_ATTACHMENTS) {
        showToast(GourdI18n.t('ui.attachment_limit', MAX_ATTACHMENTS), 'error');
        return;
    }
    // 非图片同步入队，先处理确保名额计算准确；图片走 FileReader 异步。
    // 落盘名不再区分「粘贴/拖放」来源（pasted- 前缀无消费方，2026-10-15 移除）：
    // kind 由 attachmentsType 在 processSelectedFile 内派生（file-<随机>.<ext> / image-<随机>.<ext>）。
    var acceptedOther  = otherFiles.length > 0 ? processSelectedFiles(otherFiles, 'file') : 0;
    var acceptedImages = images.length > 0 ? processSelectedFiles(images, 'image') : 0;
    if (acceptedOther + acceptedImages < otherFiles.length + images.length) {
        showToast(GourdI18n.t('ui.attachment_partial_limit', MAX_ATTACHMENTS), 'error');
    }
}

/**
 * 在当前光标处插入文本（保留换行与缩进），并同步高度与命令补全。
 * 从 handlePaste 的 HTML 分支抽出，使「图文同时粘贴」与「纯格式文本粘贴」共用一套逻辑。
 */
function insertTextAtCursor(textarea, text) {
    if (!textarea || typeof textarea.selectionStart !== 'number') return;
    var start = textarea.selectionStart;
    var end = textarea.selectionEnd;
    var before = textarea.value.substring(0, start);
    var after = textarea.value.substring(end);
    textarea.value = before + text + after;
    textarea.selectionStart = textarea.selectionEnd = start + text.length;
    autoResize(textarea);
    // 触发 input 事件以驱动斜杠命令补全，不可省
    $(textarea).trigger('input');
}

function getAttachmentsWrap() {
    return inChatMode ? chatAttachmentsWrap : welcomeAttachmentsWrap;
}

function renderAttachments() {
    // 欢迎页输入区可见期间 pendingFiles 归属欢迎页草稿（模式切换边界据此 stash/restore，
    // 见 app-base.js welcomeDraftFiles 注释）；添加附件的各异步回调统一经这里登记归属
    if (!inChatMode && pendingFiles.length > 0) welcomeFilesActive = true;
    // Render both wraps to keep them in sync when switching views
    renderAttachmentsWrap(welcomeAttachmentsWrap);
    renderAttachmentsWrap(chatAttachmentsWrap);
}

function renderAttachmentsWrap(wrap) {
    wrap.html('');
    if (pendingFiles.length === 0) {
        wrap.removeClass('has-items');
        return;
    }
    wrap.addClass('has-items');
    for (var i = 0; i < pendingFiles.length; i++) {
        var item = pendingFiles[i];
        var el = document.createElement('div');
        el.className = 'attachment-item';
        // 文件与图片统一为 60px 方形瓦片（样式见 .attachment-item-file）；名称/类型不再加徽标，
        // 全名走 title 悬浮提示
        if (item.type === 'image') {
            $(el).html('<img src="' + item.dataUrl + '" decoding="async" title="' + escapeHtml(item.name) + '"/>'
                + '<button class="attachment-item-remove" data-idx="' + i + '">&times;</button>');
        } else {
            $(el).html('<div class="attachment-item-file" title="' + escapeHtml(item.name) + '">'
                + '<span class="file-icon">' + fileIconSvg(18) + '</span>'
                + '<span class="file-name">' + escapeHtml(item.name) + '</span>'
                + '</div>'
                + '<button class="attachment-item-remove" data-idx="' + i + '">&times;</button>');
        }
        wrap.append(el);
    }
}

function clearAttachmentPreview() {
    // 先释放附件中的大对象（dataUrl、file），避免内存积压
    for (var k = 0; k < pendingFiles.length; k++) {
        releaseAttachmentData(pendingFiles[k]);
    }
    pendingFiles.length = 0;
    // 同步断开当前会话的草稿附件引用（draftFiles 与 pendingFiles 持有同一批对象），
    // 否则已发送/已清空的附件仍被 SessionState 长期持有
    if (typeof sessionMap !== 'undefined' && activeSessionId && sessionMap[activeSessionId]) {
        sessionMap[activeSessionId].draftFiles = null;
    }
    renderAttachments();
    // 重置异步操作版本号，使后续到达的旧回调失效
    _pendingFilesVersion++;
}

function removeAttachment(idx) {
    if (idx >= 0 && idx < pendingFiles.length) {
        releaseAttachmentData(pendingFiles[idx]);
        pendingFiles.splice(idx, 1);
        renderAttachments();
    }
}

function processSelectedFile(file, attachmentsType, namePrefix) {
    if (!file) return;
    if (pendingFiles.length >= MAX_ATTACHMENTS) return;
    // 大小限制由后端配置决定，不在前端人为拦截。

    // 捕获当前版本号，用于后续异步回调校验
    var currentVersion = _pendingFilesVersion;

    // 生成唯一文件名，避免服务端 uploads/ 目录同名覆盖（kind 前缀仅为磁盘可读性，
    // 发送语义由 attachmentsType 承担；不传前缀时按 kind 派生）。
    var uniqueFile = generateUniqueFile(file, namePrefix || (attachmentsType === 'image' ? 'image' : 'file'));

    if (attachmentsType === 'image') {
        // Image attachment: always treated as multimodal image
        var reader = new FileReader();
        reader.onload = function(evt) {
            if (_pendingFilesVersion !== currentVersion) return; // 过期回调，丢弃
            pendingFiles.push({ type: 'image', name: uniqueFile.name, size: uniqueFile.size, file: uniqueFile, dataUrl: evt.target.result, attachmentsType: 'image' });
            renderAttachments();
        };
        reader.onerror = function() {
            console.error('[Attachment] Image read failed:', uniqueFile.name);
        };
        reader.readAsDataURL(uniqueFile);
    } else if (file.type.indexOf('image') !== -1) {
        // File attachment + image file: show preview but mark as file type
        var reader = new FileReader();
        reader.onload = function(evt) {
            if (_pendingFilesVersion !== currentVersion) return; // 过期回调，丢弃
            pendingFiles.push({ type: 'image', name: uniqueFile.name, size: uniqueFile.size, file: uniqueFile, dataUrl: evt.target.result, attachmentsType: 'file' });
            renderAttachments();
        };
        reader.onerror = function() {
            console.error('[Attachment] Image preview read failed:', uniqueFile.name);
        };
        reader.readAsDataURL(uniqueFile);
    } else {
        pendingFiles.push({ type: 'file', name: uniqueFile.name, size: uniqueFile.size, file: uniqueFile, attachmentsType: 'file' });
        renderAttachments();
    }
}

/**
 * 批量受理附件，返回【实际受理数】供调用方判断是否需要提示“部分未添加”。
 *
 * 名额必须用本地计数器累加，不能只看 pendingFiles.length：
 * processSelectedFile 的图片分支是在 FileReader.onload 回调里才 push 的，
 * 本循环同步执行期间 pendingFiles.length 纹丝不动。旧写法在“一次性多图”
 * 场景下名额守卫完全失效，会把超额图片全部放行，最终在发送前被
 * app-streaming.js 的越限兜底整体拒发，用户只能逐个手动删附件。
 * 以前只有拖放多图会触发，改造后“粘贴多图”会让它变成高频路径。
 */
function processSelectedFiles(fileList, attachmentsType, namePrefix) {
    var room = MAX_ATTACHMENTS - pendingFiles.length;
    var taken = 0;
    for (var i = 0; i < fileList.length; i++) {
        if (taken >= room) break;
        taken++;
        processSelectedFile(fileList[i], attachmentsType, namePrefix);
    }
    return taken;
}

$(welcomeInput).on('paste', handlePaste);
$(chatInput).on('paste', handlePaste);

/* ===== Drag & Drop File Upload ===== */

/**
 * 拖放载荷是否携带文件。
 *
 * 必须先看 types 再看 files：dragover 阶段浏览器出于安全考虑拿不到 files，
 * 但 types 可读。同时该判断也是「不误伤文本拖放」的关键——在 textarea 里
 * 拖选中文本时 types 是 ['text/plain']，若无条件 preventDefault 会直接破坏
 * 原生文本拖放（真实回归）。
 */
function dragCarriesFiles(e) {
    var dt = e.dataTransfer || (e.originalEvent && e.originalEvent.dataTransfer);
    if (!dt || !dt.types) return false;
    for (var i = 0; i < dt.types.length; i++) {
        // 必须大小写无关：Chrome 对 OS 文件拖放给 'Files'，但 HTML 规范规定
        // types 应返回小写，且 setData('Files') 实测会归一为 'files'。
        // 严格比较 'Files' 会在小写实现上整体失效（含 document 护栏 → 又会导航 file://）。
        if (String(dt.types[i]).toLowerCase() === 'files') return true;
    }
    return false;
}

/**
 * 拖放目标是否在主内容区可受理范围内。
 *
 * 排除项：
 *  - .code-editor-col / .monaco-editor：code 模式的编辑器与 Git diff 查看器。
 *    Monaco 自带「拖文件进编辑器 = 插入路径文本」语义，在祖先层 preventDefault
 *    会把它打断，故整列排除。
 *  - 侧栏 / 文件树面板 / 设置浮层：它们是 body 级元素，本就不是 .main-area 后代，
 *    closest('.main-area') 自然为 false，无需单独列举。
 */
function isMainAreaDropTarget(target) {
    if (!target || typeof target.closest !== 'function') return false;
    if (target.closest('.code-editor-col, .monaco-editor')) return false;
    return !!target.closest('.main-area');
}

(function() {
    var welcomeDropZone = $('#welcomeDropZone');
    var chatDropZone = $('#chatDropZone');
    var welcomeDropOverlay = $('#welcomeDropOverlay');
    var chatDropOverlay = $('#chatDropOverlay');
    var mainArea = $('.main-area');
    var mainDropOverlay = $('#mainDropOverlay');

    // Counter to track nested enter/leave events (child elements fire their own events)
    var welcomeDragCounter = 0;
    var chatDragCounter = 0;
    var mainDragCounter = { val: 0 };

    function showOverlay(overlay) {
        overlay.addClass('active');
    }

    function hideOverlay(overlay) {
        overlay.removeClass('active');
    }

    /**
     * 受理一批拖放文件（输入框落区与主内容区落区共用）。
     *
     * 名额必须用本地计数器累加：图片分支的 push 在 FileReader 回调里，循环期间
     * pendingFiles.length 不会增长，只看它会让拖放多图突破上限（与
     * processSelectedFiles 同一类缺陷）。
     */
    function acceptDroppedFiles(files) {
        if (!files || files.length === 0) return;

        if (pendingFiles.length >= MAX_ATTACHMENTS) {
            showToast(GourdI18n.t('ui.attachment_limit', MAX_ATTACHMENTS), 'error');
            return;
        }

        // Separate files into images and non-images for proper processing
        var room = MAX_ATTACHMENTS - pendingFiles.length;
        var taken = 0;
        for (var i = 0; i < files.length; i++) {
            if (taken >= room) {
                showToast(GourdI18n.t('ui.attachment_partial_limit', MAX_ATTACHMENTS), 'error');
                break;
            }
            var file = files[i];
            if (!file) continue; // 防御：文件可能被移除
            var isImage = (file.type || '').indexOf('image/') === 0;
            taken++;
            processSelectedFile(file, isImage ? 'image' : 'file');
        }
    }

    function filesOf(e) {
        var dt = e.dataTransfer || (e.originalEvent && e.originalEvent.dataTransfer);
        return (dt && dt.files) || null;
    }

    function handleDrop(e, overlay, counterReset) {
        e.preventDefault();
        e.stopPropagation();
        counterReset.val = 0;
        hideOverlay(overlay);
        acceptDroppedFiles(filesOf(e));
    }

    /* 四个事件都以 dragCarriesFiles(e) 为门。旧实现在 dragover/drop 上无条件
       preventDefault，会直接杀死 textarea 内「拖选中文本→拖到光标处插入」的原生
       能力（实测：types 仅 ['text/plain'] 时 defaultPrevented 仍为 true）。
       只有真携带文件时才接管，文本拖放与内部 DnD（供应商排序等）均不受影响。 */
    function bindDropZone(zone, overlay, counter) {
        zone.on('dragenter', function(e) {
            if (!dragCarriesFiles(e)) return;
            e.preventDefault();
            e.stopPropagation();
            counter.val++;
            showOverlay(overlay);
        });

        zone.on('dragover', function(e) {
            if (!dragCarriesFiles(e)) return;
            e.preventDefault();
            e.stopPropagation();
            // Keep overlay visible during drag over
        });

        zone.on('dragleave', function(e) {
            if (!dragCarriesFiles(e)) return;
            e.preventDefault();
            e.stopPropagation();
            counter.val--;
            if (counter.val <= 0) {
                counter.val = 0;
                hideOverlay(overlay);
            }
        });

        zone.on('drop', function(e) {
            if (!dragCarriesFiles(e)) return;
            handleDrop(e, overlay, counter);
        });
    }

    bindDropZone(welcomeDropZone, welcomeDropOverlay, { val: welcomeDragCounter });
    bindDropZone(chatDropZone, chatDropOverlay, { val: chatDragCounter });

    /* ── 主内容区落区 ──────────────────────────────────────────
       原落区只有两个输入框（实测仅占视口 8.25%），拖到消息区/空白处一律静默
       无反应。此处把 .main-area 整体接管为落区，并排除 Monaco 编辑器列。

       输入框落区（bindDropZone）在 dragenter/dragover/drop 上都已 stopPropagation，
       故拖到输入框时不会冒泡到这里，两层不会重复受理、也不会双遮罩叠加。 */
    if (mainArea.length) {
        mainArea.on('dragenter', function(e) {
            if (!dragCarriesFiles(e) || !isMainAreaDropTarget(e.target)) return;
            e.preventDefault();
            mainDragCounter.val++;
            showOverlay(mainDropOverlay);
        });

        mainArea.on('dragover', function(e) {
            if (!dragCarriesFiles(e) || !isMainAreaDropTarget(e.target)) return;
            e.preventDefault();
        });

        mainArea.on('dragleave', function(e) {
            if (!dragCarriesFiles(e)) return;
            mainDragCounter.val--;
            if (mainDragCounter.val <= 0) {
                mainDragCounter.val = 0;
                hideOverlay(mainDropOverlay);
            }
        });

        mainArea.on('drop', function(e) {
            mainDragCounter.val = 0;
            hideOverlay(mainDropOverlay);
            if (!dragCarriesFiles(e) || !isMainAreaDropTarget(e.target)) return;
            e.preventDefault();
            acceptDroppedFiles(filesOf(e));
        });
    }

    /* ── 全局拖放导航护栏 ────────────────────────────────────────
       落区之外（侧栏、文件树、设置浮层、Monaco）松手时，浏览器默认行为是导航到
       file:// 该文件。桌面壳层的导航守卫又会把它交给系统：Tauri 的 open_external
       无 scheme 白名单，会用 rundll32 直接以系统默认程序打开该文件。
       这里在 document 层对「携带文件的拖放」统一 preventDefault，从源头消灭导航。

       只拦文件不拦文本（dragCarriesFiles），故 textarea 内的文本拖放、
       模型设置页的供应商拖拽排序（内部 DnD，types 不含 Files）均不受影响。 */
    $(document).on('dragover.dropguard drop.dropguard', function(e) {
        if (!dragCarriesFiles(e)) return;
        e.preventDefault();
    });
    // dragend / 窗口失焦时兜底收起遮罩，避免计数器因异常路径未归零而卡住
    $(document).on('dragend.dropguard dragexit.dropguard', function() {
        mainDragCounter.val = 0;
        hideOverlay(mainDropOverlay);
    });
})();

// Attachment remove buttons / image zoom - use event delegation on both wraps
function onAttachmentsWrapClick(e) {
    var btn = e.target.closest('.attachment-item-remove');
    if (btn) {
        removeAttachment(parseInt(btn.getAttribute('data-idx')));
        return;
    }
    // 缩略图点击放大（复用消息区同一套 lightbox）
    var img = e.target.closest('.attachment-item img');
    if (img && typeof openLightbox === 'function') openLightbox(img.src);
}
welcomeAttachmentsWrap.on('click', onAttachmentsWrapClick);
chatAttachmentsWrap.on('click', onAttachmentsWrapClick);

// Attach button handlers
$('#welcomeAttachBtn').on('click', function(e) {
    e.stopPropagation();
    $('#welcomeAttachInput')[0].click();
});
$('#chatAttachBtn').on('click', function(e) {
    e.stopPropagation();
    $('#chatAttachInput')[0].click();
});
$('#welcomeAttachInput').on('change', function(e) {
    if (e.target.files && e.target.files.length > 0) processSelectedFiles(e.target.files, 'file');
    e.target.value = '';
});
$('#chatAttachInput').on('change', function(e) {
    if (e.target.files && e.target.files.length > 0) processSelectedFiles(e.target.files, 'file');
    e.target.value = '';
});

// Image button handlers
$('#welcomeImageBtn').on('click', function(e) {
    e.stopPropagation();
    $('#welcomeImageInput')[0].click();
});
$('#chatImageBtn').on('click', function(e) {
    e.stopPropagation();
    $('#chatImageInput')[0].click();
});
$('#welcomeImageInput').on('change', function(e) {
    if (e.target.files && e.target.files.length > 0) processSelectedFiles(e.target.files, 'image');
    e.target.value = '';
});
$('#chatImageInput').on('change', function(e) {
    if (e.target.files && e.target.files.length > 0) processSelectedFiles(e.target.files, 'image');
    e.target.value = '';
});

/* ===== Plus 聚合菜单（“+”弹出菜单，chat/code 模式共用） =====
   菜单项沿用原工具条按钮 ID（attach/image/cmd/skill/agent/loop/history），
   各自的动作绑定（app-ui/app-history）无需改动，这里只负责菜单本身的开关。 */
(function() {
    var $plusWraps = $('.plus-menu-wrap');
    if (!$plusWraps.length) return;
    function setSubmenuExpanded($triggers, expanded) {
        $triggers.attr('aria-expanded', expanded ? 'true' : 'false').each(function () {
            // 工具栏的连接器摘要与原菜单入口指向同一面板，共用开关状态。
            $('.conn-picked-summary[data-panel="' + $(this).attr('data-submenu') + '"]')
                .attr('aria-expanded', expanded ? 'true' : 'false');
        });
    }
    function closeSubmenus($wrap) {
        $wrap.find('.plus-submenu').removeClass('open opens-left opens-down').attr('aria-hidden', 'true').css('max-height', '');
        $wrap.find('.plus-btn').attr('aria-expanded', $wrap.hasClass('open') ? 'true' : 'false');
        setSubmenuExpanded($wrap.find('.plus-submenu-trigger'), false);
    }
    function layoutSubmenu($trigger, $panel) {
        if (!$trigger.length || !$panel.length) return;
        var rect = $trigger[0].getBoundingClientRect();
        var margin = 12;
        var vw = window.innerWidth || document.documentElement.clientWidth || 0;
        var vh = window.innerHeight || document.documentElement.clientHeight || 0;
        var menu = $trigger.closest('.plus-menu')[0];
        var anchor = menu ? menu.getBoundingClientRect() : rect;
        var width = Math.max(0, Math.min(320, vw - margin * 2));
        var maxHeight = Math.max(0, Math.min(440, vh - margin * 2));
        $panel.css({ width: width + 'px', maxHeight: maxHeight + 'px' });
        var panelWidth = $panel.outerWidth() || width;
        var panelHeight = Math.min($panel.outerHeight() || maxHeight, maxHeight);
        var openLeft = anchor.right + panelWidth + 8 > vw - margin && anchor.left - panelWidth - 8 >= margin;
        var left = openLeft ? anchor.left - panelWidth - 8 : anchor.right + 8;
        left = Math.max(margin, Math.min(left, vw - panelWidth - margin));
        var top = Math.max(margin, Math.min(rect.top, vh - panelHeight - margin));
        $panel.toggleClass('opens-left', openLeft).css({ left: left + 'px', right: 'auto', top: top + 'px', bottom: 'auto' });
    }
    window.repositionPlusSubmenus = function () {
        $('.plus-submenu.open').each(function () {
            var $panel = $(this);
            var $trigger = $('.plus-submenu-trigger[data-submenu="' + this.id + '"]');
            layoutSubmenu($trigger, $panel);
        });
    };
    function openSubmenu($wrap, $trigger) {
        var panelId = $trigger.attr('data-submenu');
        if (!panelId) return;
        if (typeof window.closeAllToolbarPanels === 'function') window.closeAllToolbarPanels();
        $wrap.addClass('open').find('.plus-btn').attr('aria-expanded', 'true');
        closeSubmenus($wrap);
        var $panel = $('#' + panelId);
        if (!$panel.length) return;
        $panel.addClass('open').attr('aria-hidden', 'false');
        setSubmenuExpanded($trigger, true);
        layoutSubmenu($trigger, $panel);
        $(document).trigger('plus:submenu-open', [panelId]);
        var $search = $panel.find('.plus-submenu-search-input').first();
        if ($search.length) setTimeout(function() { $search.trigger('focus'); }, 0);
    }
    window.closePlusSubmenus = function() {
        $plusWraps.each(function() { closeSubmenus($(this)); });
    };
    $plusWraps.each(function() {
        var wrapEl = this;
        var $wrap = $(wrapEl);
        // “+”按钮：开关菜单，并与其他弹出面板互斥
        $wrap.find('.plus-btn').on('click', function(e) {
            e.stopPropagation();
            var opening = !$wrap.hasClass('open');
            closePlusMenus(wrapEl);
            if (opening) closeSubmenus($wrap);
            if (opening && typeof window.closeAllToolbarPanels === 'function') window.closeAllToolbarPanels();
            $wrap.toggleClass('open', opening);
            $wrap.find('.plus-btn').attr('aria-expanded', opening ? 'true' : 'false');
            if (!opening) closeSubmenus($wrap);
        });
        // submenu trigger 保持父菜单打开；其他动作沿用原逻辑并在动作执行后收起。
        $wrap.on('click', '.plus-submenu-trigger', function(e) {
            e.preventDefault();
            e.stopPropagation();
            var $trigger = $(this);
            var isOpen = $trigger.attr('aria-expanded') === 'true';
            if (isOpen) {
                closeSubmenus($wrap);
                $wrap.find('.plus-btn').trigger('focus');
            } else {
                openSubmenu($wrap, $trigger);
            }
        });
        $wrap.find('.plus-menu-item:not(.plus-submenu-trigger)').on('click', function() {
            setTimeout(function() { closePlusMenus(null); }, 0);
        });
    });
    function closePlusMenus(exceptEl) {
        $plusWraps.each(function() {
            if (this === exceptEl) return;
            var $wrap = $(this);
            closeSubmenus($wrap);
            $wrap.removeClass('open').find('.plus-btn').attr('aria-expanded', 'false');
        });
        $('.conn-picked-summary').attr('aria-expanded', 'false');
    }
    window.closePlusMenus = closePlusMenus;
    // 点击菜单外部关闭
    $(document).on('mousedown', function(e) {
        // 摘要属于同一个面板入口，保留其 click 前的展开状态，已打开时再点即可收起。
        if (!$(e.target).closest('.plus-menu-wrap, .conn-picked-summary').length) closePlusMenus(null);
    });

    $(document).on('click', '.plus-submenu-manage[data-skills-view="connectors"]', function(e) {
        e.preventDefault();
        e.stopPropagation();
        if (typeof window.openSkills === 'function') window.openSkills();
        if (typeof window.switchSkillsView === 'function') window.switchSkillsView('connectors');
        closePlusMenus(null);
    });
    $(document).on('click', '.plus-submenu-manage[data-skills-view="installed"]', function(e) {
        e.preventDefault();
        e.stopPropagation();
        if (typeof window.openSkills === 'function') window.openSkills();
        if (typeof window.switchSkillsView === 'function') window.switchSkillsView('installed');
        closePlusMenus(null);
    });
    // Esc 先收起二级面板，再关闭父菜单。
    $(document).on('keydown', function(e) {
        if (e.key !== 'Escape') return;
        var $openPanel = $('.plus-submenu.open').first();
        if ($openPanel.length) {
            e.preventDefault();
            e.stopPropagation();
            var $wrap = $openPanel.closest('.plus-menu-wrap');
            var $trigger = $wrap.find('.plus-submenu-trigger[aria-expanded="true"]').first();
            closeSubmenus($wrap);
            $trigger.trigger('focus');
            return;
        }
        closePlusMenus(null);
    });
    $(window).on('resize', window.repositionPlusSubmenus);
})();

/* ===== Marked ===== */
if (typeof marked !== 'undefined') { marked.setOptions({ breaks: true, gfm: true }); }

/* ===== 裸链接自动识别（修正中文语境下「链接吞掉后文」） =====
 * marked 的 GFM autolink 以「非空白」界定 URL 结尾，而汉字与全角标点都不是空白，
 * 于是「设计稿在这，https://a.com/x，去实现官网改版」会把 URL 之后的整段中文一起
 * 吞进 <a>，还被 encodeURI 编进 href —— 表现为链接无限长、正文全部变蓝、点击跳错地址。
 * 这里用「仅 RFC3986 ASCII 字符集」的内联扩展顶掉内置 url 规则（inline 扩展先于内置执行）：
 * 汉字/全角标点天然成为边界，再按句读、引号、未闭合括号裁掉结尾噪声。
 * 不注册 start 钩子：内置 text 规则本就在 https?:// 处断开，保留 <url> 尖括号 autolink 语义。
 * 邮箱等其余形态仍交回 marked 内置处理；链接标签内部（state.inLink）不重复建链。 */
/*AUTOLINK-CORE-START*/
var AUTOLINK_RE = /^((?:https?:\/\/|ftp:\/\/|www\.)[A-Za-z0-9\-._~:\/?#\[\]@!$&'()*+,;=%]+)/;
var AUTOLINK_TRIM_TAIL = /[.,;:!?*_'"~&]+$/;

function gourdLinkBracketsBalanced(s) {
    var pairs = [['(', ')'], ['[', ']'], ['{', '}']];
    for (var i = 0; i < pairs.length; i++) {
        var open = 0, close = 0;
        for (var j = 0; j < s.length; j++) {
            var ch = s.charAt(j);
            if (ch === pairs[i][0]) open++;
            else if (ch === pairs[i][1]) close++;
        }
        if (close > open) return false;
    }
    return true;
}

function trimAutoLink(url) {
    var s = url;
    for (var guard = 0; guard < 8; guard++) {
        var before = s;
        s = s.replace(AUTOLINK_TRIM_TAIL, '');
        if (/[\)\]}]$/.test(s) && !gourdLinkBracketsBalanced(s)) s = s.slice(0, -1);
        if (s === before) break;
    }
    return s;
}

function gourdAutoLinkExtension() {
    return {
        extensions: [{
            name: 'gourdAutolink',
            level: 'inline',
            tokenizer: function(src) {
                var state = this.lexer && this.lexer.state;
                if (state && state.inLink) return undefined;
                var m = AUTOLINK_RE.exec(src);
                if (!m) return undefined;
                var url = trimAutoLink(m[0]);
                if (!url) return undefined;
                return {
                    type: 'link',
                    raw: url,
                    text: url,
                    href: /^www\./i.test(url) ? 'http://' + url : url,
                    title: null,
                    tokens: [{ type: 'text', raw: url, text: url }]
                };
            }
        }]
    };
}
/*AUTOLINK-CORE-END*/
/*AUTOLINK-REG-START*/
if (typeof marked !== 'undefined') { marked.use(gourdAutoLinkExtension()); }
/*AUTOLINK-REG-END*/
/*EXTERNAL-LINK-GUARD-START*/
/* ===== 外链一律交给外部浏览器，禁止在应用窗口内导航 =====
 * 消息正文由 marked 渲染，链接形如 <a href="https://…">（不带 target）。点击这种锚点的
 * 默认行为是「当前窗口导航」：浏览器 / WebGate 直连模式下没有桌面壳的 on_navigation
 * 守卫，当前标签会被外部网页整个替换（"页面啥都被替换了"）。
 *
 * 这里在 document 的 **capture 阶段** 统一接管外部 http(s) 链接：先 preventDefault 掐断
 * 应用内导航，再 window.open(url,'_blank') —— 桌面壳已注册的 on_new_window 会把它交给
 * 系统浏览器（src-tauri/src/external_link.rs → shell().open()）；浏览器端则开新标签，
 * 应用页面始终保留。external_link.rs 首行注释即把 window.open 列为该 handler 的触发源。
 *
 * 判定范围刻意收窄，与 Rust 侧 external_link::is_internal_url 对齐，避免误伤：
 *   - 只认绝对 http(s)；#锚点 / mailto: / javascript: / file: / data: / blob: 一律放行；
 *   - 同源（含相对链接）、localhost / 127.0.0.1 / ::1（内核与 dev server）、
 *     tauri.localhost 及其子域（桌面壳自定义源）都算内部，放行；
 *   - 只有 target=_blank 的既有外链（设置页那批）沿用原链路，不重复接管：桌面壳
 *     由 on_new_window 交系统浏览器、浏览器端开新标签，都不会替换当前页；
 *     target=_self/_top/_parent/命名窗口/无 target 一律接管（无父框架时它们等价于
 *     当前窗口导航，且消息正文允许 raw HTML，可被注入这类链接）；
 *   - 带 download 属性、非主键点击放行，保留原生语义。
 * 修饰键（Ctrl/Shift/Alt/Meta）放行交浏览器原生语义（后台新标签/新窗口）：这些行为
 * 本就不会替换当前页，且避免 window.open 被 popup blocker 拦成「点了没反应」。
 * 用 capture 而非冒泡委托，是为了先于任何业务 click 处理器执行，杜绝被 stopPropagation 绕过。 */
(function () {
    function isExternalHttpLink(a) {
        var proto = String(a.protocol || '').toLowerCase();
        if (proto !== 'http:' && proto !== 'https:') return false;
        if (a.hasAttribute && a.hasAttribute('download')) return false;
        var host = String(a.hostname || '').toLowerCase();
        var here = String((window.location && window.location.hostname) || '').toLowerCase();
        if (!host || host === here) return false;
        if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return false;
        if (host === 'tauri.localhost' || /\.tauri\.localhost$/.test(host)) return false;
        return true;
    }
    document.addEventListener('click', function (e) {
        if (e.defaultPrevented) return;
        if (typeof e.button === 'number' && e.button !== 0) return;
        if (e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return;
        var t = e.target;
        var a = (t && t.closest) ? t.closest('a[href]') : null;
        if (!a) return;
        var inMessage = a.closest && a.closest('.md-content, .msg-content, .message-content');
        if (inMessage && typeof window.classifyMessageLink === 'function'
                && typeof window.openMessageLinkPreview === 'function') {
            var previewInfo = window.classifyMessageLink(a.getAttribute('href'),
                typeof window.messagePreviewRoot === 'function' ? window.messagePreviewRoot() : '');
            /* 除 external（交回既有外链守卫）与 ignore（#锚点）外，一律接管：
               - web-card / media-card → 右侧查看器预览；
               - artifact → filer 预览，失败开所在文件夹；
               - artifact-miss / local-file → 开所在文件夹；
               - block（javascript:/data:/vbscript:）→ 什么都不做，但必须 preventDefault。
               【为什么不能再放行本机路径的默认导航】file: / 裸盘符路径的默认导航会被壳层
               external_link.rs 拒绝（非 http(s)），用户看到的就是「点了毫无反应」。 */
            if (previewInfo && previewInfo.action !== 'external' && previewInfo.action !== 'ignore') {
                e.preventDefault();
                window.openMessageLinkPreview(previewInfo);
                return;
            }
        }
        var tgt = String(a.getAttribute('target') || '').toLowerCase();
        if (tgt === '_blank') return;
        if (!isExternalHttpLink(a)) return;
        e.preventDefault();                 // 关键：绝不让当前应用窗口导航
        try { window.open(a.href, '_blank', 'noopener,noreferrer'); }
        catch (err) { /* window.open 被拦也不能退回应用内导航，静默即可 */ }
    }, true);
})();
/*EXTERNAL-LINK-GUARD-END*/
/*SANITIZE-START*/
/* ===== Markdown 输出净化 =====
 * marked 默认**不转义 raw HTML**（消息正文、工具输出、网页抓取内容里都可能带
 * `<img onerror=…>` / `<iframe>` / `javascript:` 链接），而本文件到处把这些
 * 字符串写进 `innerHTML`。桌面壳的 tauri.conf.json 又长期是 `csp: null`
 * （见该文件 security 段），等于「可控 HTML + 无 CSP + 全功能 IPC 桥
 * （authLogin/remoteConnect/updaterInstall）」串成一条注入链。
 *
 * 这里在**唯一出口**上做白名单净化：只保留 Markdown 结构需要的标签/属性，
 * 其余（script/iframe/object/embed/form/…、全部 on* 事件属性、javascript:/vbscript:
 * /data:text/html 的 URL）一律剔除。放在渲染出口而不是各调用点，是因为调用点
 * 有几十处（流式 tail、stable 段、历史消息、mermaid、工具输出回显）。
 *
 * 用 <template> 解析：模板内容的脚本不会执行、资源不会加载，比临时 div 安全。 */
var _SANITIZE_ALLOWED_TAGS = {
    A: 1, P: 1, BR: 1, HR: 1, SPAN: 1, DIV: 1, STRONG: 1, B: 1, EM: 1, I: 1, U: 1, S: 1,
    DEL: 1, INS: 1, MARK: 1, SUB: 1, SUP: 1, SMALL: 1, KBD: 1, ABBR: 1, CITE: 1, Q: 1,
    H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1,
    UL: 1, OL: 1, LI: 1, DL: 1, DT: 1, DD: 1,
    BLOCKQUOTE: 1, PRE: 1, CODE: 1, TABLE: 1, THEAD: 1, TBODY: 1, TFOOT: 1, TR: 1, TH: 1, TD: 1,
    IMG: 1, FIGURE: 1, FIGCAPTION: 1, DETAILS: 1, SUMMARY: 1,
    /* GFM 任务列表 `- [ ]` 渲染成 <input type="checkbox" disabled>；只放行这一种
     * input（见下方 tag === 'INPUT' 分支），其余 type 一律剔除，避免消息正文里
     * 塞一个可输入的假登录表单。 */
    INPUT: 1,
    /* 【SVG 内联渲染 · 借鉴 loopra markdown-schema】AI 回复里的 SVG 插画/动画
     * （SMIL：animate/animateTransform/animateMotion + mpath）此前被整棵剔除，
     * 用户看到的就是「HTML/SVG 展示不出来」。这里按 loopra 同款白名单放行
     * 纯图形标签：SVG 子集不含 script/foreignObject/handler 属性（都不在名单），
     * <use>/<image> 的 href 仍走 _sanitizeUrlAllowed（javascript:/data:text/html
     * 拦截、外部引用剔除），style 里的 url() 照旧被拒 —— 注入面没有扩大。
     * 注意：TreeWalker 的 tagName 对 SVG 子元素保留原大小写（linearGradient），
     * 统一 toUpperCase 后匹配，故这里全用大写键。 */
    SVG: 1, G: 1, DEFS: 1, SYMBOL: 1, USE: 1, IMAGE: 1, SWITCH: 1,
    PATH: 1, RECT: 1, CIRCLE: 1, ELLIPSE: 1, LINE: 1, POLYLINE: 1, POLYGON: 1,
    TEXT: 1, TSPAN: 1, TEXTPATH: 1,
    LINEARGRADIENT: 1, RADIALGRADIENT: 1, STOP: 1, PATTERN: 1,
    CLIPPATH: 1, MASK: 1, MARKER: 1,
    ANIMATE: 1, ANIMATETRANSFORM: 1, ANIMATEMOTION: 1, MPATH: 1, SET: 1,
    TITLE: 1, DESC: 1
};
var _SANITIZE_ALLOWED_ATTRS = {
    href: 1, title: 1, src: 1, alt: 1, 'class': 1, id: 1, lang: 1, start: 1, align: 1,
    colspan: 1, rowspan: 1, scope: 1, width: 1, height: 1, open: 1, type: 1, checked: 1, disabled: 1, value: 1,
    /* 外链 guard（EXTERNAL-LINK-GUARD）依赖 `target=_blank` 与 `download` 判断
     * 是否接管点击；`rel=noopener noreferrer` 是既有外链语义。删掉它们会让
     * 下载链接被误当成普通外链打开、外链判定分支静默改变，属功能回归。 */
    target: 1, download: 1, rel: 1, style: 1,
    /* SVG 几何/绘制属性（loopra SVG_ATTRS 同款 + 常用补齐）。全部是纯数值/
     * 枚举/颜色/路径数据，不承载 URL 与脚本；href 复用上方既有净化分支。 */
    viewbox: 1, d: 1, points: 1, fill: 1, 'fill-rule': 1, 'fill-opacity': 1,
    stroke: 1, 'stroke-width': 1, 'stroke-linecap': 1, 'stroke-linejoin': 1,
    'stroke-dasharray': 1, 'stroke-dashoffset': 1, 'stroke-opacity': 1, 'stroke-miterlimit': 1,
    cx: 1, cy: 1, r: 1, rx: 1, ry: 1, x: 1, y: 1, x1: 1, y1: 1, x2: 1, y2: 1,
    dx: 1, dy: 1, opacity: 1, transform: 1, 'transform-origin': 1,
    'font-size': 1, 'font-family': 1, 'font-weight': 1, 'text-anchor': 1, 'dominant-baseline': 1,
    'letter-spacing': 1, 'paint-order': 1, 'vector-effect': 1,
    offset: 1, 'stop-color': 1, 'stop-opacity': 1, gradientunits: 1, gradienttransform: 1,
    patternunits: 1, patterncontentunits: 1, clippathunits: 1, maskunits: 1, maskcontentunits: 1,
    markerwidth: 1, markerheight: 1, refx: 1, refy: 1, orient: 1, markerunits: 1,
    'clip-path': 1, 'clip-rule': 1, mask: 1, filter: 1,
    'marker-start': 1, 'marker-mid': 1, 'marker-end': 1,
    preserveaspectratio: 1, xmlns: 1, 'xmlns:xlink': 1, 'xlink:href': 1,
    /* SMIL 动画属性（loopra：dur/begin/values/repeatCount 同款 + 补齐）。
     * animate 的 fill="freeze" 复用上方绘制属性 fill 键。 */
    dur: 1, begin: 1, end: 1, values: 1, 'from': 1, to: 1, by: 1,
    repeatcount: 1, repeatdur: 1, restart: 1,
    keytimes: 1, keysplines: 1, calcmode: 1, attributename: 1, attributetype: 1,
    additive: 1, accumulate: 1, rotate: 1, path: 1
};
/* SVG 子集标签集合：这些标签上的 style/URL 净化走 SVG 专用分支 */
var _SANITIZE_SVG_TAGS = {
    SVG: 1, G: 1, DEFS: 1, SYMBOL: 1, USE: 1, IMAGE: 1, SWITCH: 1,
    PATH: 1, RECT: 1, CIRCLE: 1, ELLIPSE: 1, LINE: 1, POLYLINE: 1, POLYGON: 1,
    TEXT: 1, TSPAN: 1, TEXTPATH: 1,
    LINEARGRADIENT: 1, RADIALGRADIENT: 1, STOP: 1, PATTERN: 1,
    CLIPPATH: 1, MASK: 1, MARKER: 1,
    ANIMATE: 1, ANIMATETRANSFORM: 1, ANIMATEMOTION: 1, MPATH: 1, SET: 1,
    TITLE: 1, DESC: 1
};
/* 这几个属性放行但值必须受控，避免白名单变成注入面。 */
function _sanitizeAttrAllowed(name, value) {
    var v = String(value == null ? '' : value).toLowerCase();
    if (name === 'target') {
        return v === '_blank' || v === '_self' || v === '_top' || v === '_parent';
    }
    if (name === 'rel') {
        // 仅允许空白分隔的安全 token，出现其它字符一律剔除
        return /^[\s]*(noopener|noreferrer|nofollow|noopener\s+noreferrer|noreferrer\s+noopener|external|tag|help|license|prev|next|author|bookmark|search)[\s]*$/.test(v)
            || /^(\s*(noopener|noreferrer|nofollow|external|tag|help|license|prev|next|author|bookmark|search)\s*)+$/.test(v);
    }
    if (name === 'download') return true; // 值只是建议文件名，浏览器不执行它
    if (name === 'style') {
        // CSS 里的 url()/expression/@import/behavior 可加载外部资源或执行脚本
        return v.indexOf('url(') === -1 && v.indexOf('expression') === -1 &&
               v.indexOf('@import') === -1 && v.indexOf('behavior:') === -1 &&
               v.indexOf('javascript:') === -1 && v.indexOf('vbscript:') === -1;
    }
    return true;
}
/* URL 属性只放行这三类协议；`javascript:`/`vbscript:`/`data:text/html` 全部拦掉
 * （`data:image/*` 例外：附件缩略图走内联 dataUrl）。 */
function _sanitizeUrlAllowed(value, isImageSrc) {
    var v = String(value == null ? '' : value);
    // 去掉前导空白与控制字符后再判定，防 `java\tscript:` 这类绕过
    var probe = v.replace(/[\u0000-\u0020\u00a0]+/g, '').toLowerCase();
    if (probe.indexOf('javascript:') === 0 || probe.indexOf('vbscript:') === 0) return false;
    if (probe.indexOf('data:') === 0) return isImageSrc === true && probe.indexOf('data:image/') === 0;
    return true;
}
function gourdSanitizeHtml(html) {
    if (typeof html !== 'string' || html.length === 0) return html;
    // 快速路径：文本里没有任何标签就不必进 DOM 解析（流式 tail 每帧都走这里）
    if (html.indexOf('<') < 0) return html;
    var tpl;
    try { tpl = document.createElement('template'); } catch (e) { tpl = null; }
    if (!tpl || !('content' in tpl)) {
        // 极端兜底：无法解析就整段转义，宁可丢格式也不执行
        return html.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
    tpl.innerHTML = html;
    var root = tpl.content;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, null);
    var doomed = [];
    var node = walker.nextNode();
    while (node) {
        var tag = String(node.tagName || '').toUpperCase();
        if (_SANITIZE_ALLOWED_TAGS[tag] !== 1) {
            // 未白名单标签整棵丢弃（script/iframe/math/form/foreignObject 等；SVG 已白名单）
            doomed.push(node);
        } else if (tag === 'INPUT' && String(node.getAttribute('type') || '').toLowerCase() !== 'checkbox') {
            // 只保留任务列表的复选框；其它 input 视同危险标签
            doomed.push(node);
        } else {
            var attrs = Array.prototype.slice.call(node.attributes || []);
            for (var i = 0; i < attrs.length; i++) {
                var name = String(attrs[i].name || '').toLowerCase();
                var value = attrs[i].value;
                if (name.indexOf('on') === 0 || !_SANITIZE_ALLOWED_ATTRS[name]) {
                    node.removeAttribute(attrs[i].name);
                    continue;
                }
                if (!_sanitizeAttrAllowed(name, value)) {
                    node.removeAttribute(attrs[i].name);
                    continue;
                }
                // SMIL 只允许动画几何/样式属性，禁 href/style/class 等可导航/外链目标
                if (name === 'attributename' &&
                    /^(href|xlink:href|src|style|class|on.*|formaction|action)$/i.test(String(value).trim())) {
                    node.removeAttribute(attrs[i].name);
                    continue;
                }
                // SMIL values/from/to/by 可能把 javascript: URL 动画进 href 类属性，
                // 出现脚本协议一律剔除整个值（正常动画值不含这些子串）。
                // 【codereview 修复】判定前先把数字字符引用（&#9;/&#x9;）还原成
                // 真实字符、再剥空白/控制字符（与 _sanitizeUrlAllowed 同口径）：
                // `java&#9;script:`（TAB）等混淆写法在 SVG URL 解析时会被浏览器
                // 剥掉，不还原+不剥就放行等于给 href 动画留了绕过通道（已实证）。
                // 正常动画值（数字/颜色/路径/rotate 列表）不含这些子串，无误杀。
                if ((name === 'values' || name === 'from' || name === 'to' || name === 'by') &&
                    /javascript:|vbscript:|data:text\/html/i.test(
                        String(value)
                            .replace(/&#x([0-9a-f]+);?/gi, function (m, h) { return String.fromCharCode(parseInt(h, 16)); })
                            .replace(/&#(\d+);?/g, function (m, d) { return String.fromCharCode(parseInt(d, 10)); })
                            .replace(/[\u0000-\u0020\u00a0]+/g, ''))) {
                    node.removeAttribute(attrs[i].name);
                    continue;
                }
                if (name === 'href' || name === 'src' || name === 'xlink:href') {
                    var isImgUrl = (tag === 'IMG' || tag === 'IMAGE') && (name === 'src' || name === 'href' || name === 'xlink:href');
                    if (!_sanitizeUrlAllowed(value, isImgUrl)) {
                        node.removeAttribute(attrs[i].name);
                    } else if (_SANITIZE_SVG_TAGS[tag] === 1 && String(value).charAt(0) !== '#' && String(value).indexOf('data:') !== 0) {
                        // SVG 引用（use/image/mpath/textPath）只允许文档内 #fragment 或
                        // data:image；外部 URL 一律剔除，杜绝经 SVG 发起的网络外带。
                        node.removeAttribute(attrs[i].name);
                    }
                }
            }
        }
        node = walker.nextNode();
    }
    for (var k = 0; k < doomed.length; k++) {
        var el = doomed[k];
        if (el.parentNode) el.parentNode.removeChild(el);
    }
    return tpl.innerHTML;
}
window.gourdSanitizeHtml = gourdSanitizeHtml;
/*SANITIZE-END*/
var _mdCache = new Map();
var _MD_CACHE_MAX = 100;
var _MD_CACHE_MAX_LENGTH = 5000; // 超过此长度的文本不缓存（避免大字符串 Key 占用过多内存）
function renderMd(text) {
    if (typeof marked !== 'undefined') {
        if (!text) return '';
        if (text.length < _MD_CACHE_MAX_LENGTH) {
            var cached = _mdCache.get(text);
            if (cached) return cached;
            var html = gourdSanitizeHtml(marked.parse(text));
            _mdCache.set(text, html);
            if (_mdCache.size > _MD_CACHE_MAX) {
                var firstKey = _mdCache.keys().next().value;
                _mdCache.delete(firstKey);
            }
            return html;
        }
        return gourdSanitizeHtml(marked.parse(text));
    }
    return text.replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/\n/g,'<br>');
}

/* 清空 Markdown 缓存（供会话切换/回放结束时调用，释放临时内存） */
function clearMdCache() {
    _mdCache.clear();
}
window.clearMdCache = clearMdCache;

/* ===== 流式增量 Markdown 渲染器（修复展开态逐帧闪烁） =====
 * 根因：传统流式渲染每帧 `el.innerHTML = renderMd(全量缓冲)`，展开后浏览器每帧
 * 重建全部 DOM 节点并对可见大子树做全量 style/layout/paint → 整块闪烁，输出越多越严重。
 * 增量策略（每帧成本 O(tail) 而非 O(全量)）：
 *  - stable 段：经 marked.lexer 确认已闭合的块级 token，直挂 host（保持 .md-content 直接子级结构，
 *    兼容现有 `> :first-child` 等 CSS），insertAdjacentHTML 只追加一次、永不重建；
 *  - tail 段：仅最后一个未完成块，包在单个 .md-stream-tail 里每帧重建（空 div 无边框/padding，
 *    外边距可穿透折叠，视觉与平铺渲染一致）；
 *  - 未闭合代码围栏：常驻 <pre><code>，用文本节点 O(delta) 追加，围栏闭合时整块渲染归入 stable；
 *  - finish()：一次性全量渲染收尾，保证最终结果与传统渲染逐字一致（高亮/mermaid/按钮仍由调用方执行）。
 * 渲染器只接管元素的「流式阶段」；一次性 renderMd 路径（历史加载/用户消息等）不受影响。 */
/*STREAMMD-START*/
function createStreamMd(hostEl) {
    var r = {
        host: hostEl,
        buf: '',
        stableLen: 0,
        inFence: false,
        fenceMarker: '',
        fenceStart: 0,
        fenceFrom: 0,
        fenceConsumed: 0,
        tailEl: null,
        fencePre: null,
        fenceCode: null,
        rafId: 0,
        timerId: 0,
        active: false,
        afterRender: null
    };
    function ensureTail() {
        if (!r.tailEl) {
            r.tailEl = document.createElement('div');
            r.tailEl.className = 'md-stream-tail';
            r.host.appendChild(r.tailEl);
        }
    }
    function schedule() {
        if (!r.host || !r.active) return;
        if (r.rafId || r.timerId) return;
        // 桌面窗口被遮挡/最小化时 Chromium 会停发 rAF（默认 backgroundThrottling），
        // 纯 rAF 调度会让流式渲染整个冻结、结尾一次性补画（"攒批"假象）。
        // 故 rAF 之外恒挂一个定时器兜底（遮挡时 document.hidden 仍为 false，单靠 hidden 判不够），
        // 谁先唤醒谁驱动 tick，另一个在 tick 开头取消。
        r.timerId = setTimeout(tick, 120);
        if (!(typeof document !== 'undefined' && document.hidden)) {
            r.rafId = requestAnimationFrame(tick);
        }
    }
    function mdParse(t) {
        // 流式路径同样必须净化：tail/stable 段都是直接 insertAdjacentHTML 进 DOM 的
        if (typeof marked !== 'undefined') return gourdSanitizeHtml(marked.parse(t));
        return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
    }
    function mdEscape(t) {
        return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
    // 在 rem 中查找围栏开启行（行首最多 3 空格），返回 {index, marker, headLen, lang} 或 null
    function findFenceOpen(rem) {
        var re = /^ {0,3}(`{3,}|~{3,})(.*)$/gm;
        var m;
        while ((m = re.exec(rem))) {
            // 开启行尚未结束（流式半行，m[0] 后无 \n）时不判定，等行完整再确认，
            // 避免半行误判（如 info string 的反引号稍后才到达）
            if (m.index + m[0].length >= rem.length) continue;
            // CommonMark：反引号围栏的 info string 不得含反引号，此类行不是围栏开启（与 marked 判定对齐）
            if (m[1].charAt(0) === '`' && m[2].indexOf('`') >= 0) continue;
            return { index: m.index, marker: m[1], headLen: m[0].length, lang: (m[2] || '').trim() };
        }
        return null;
    }
    // 从 from 起查找与 marker 同字符、长度不小于它的围栏关闭行，返回该行结束偏移（含行尾 \n），-1 为未闭合
    function findFenceClose(buf, from, marker) {
        var re = /^ {0,3}(`{3,}|~{3,})[ \t]*$/gm;
        re.lastIndex = from;
        var m = re.exec(buf);
        while (m) {
            var run = m[1];
            if (run.charAt(0) === marker.charAt(0) && run.length >= marker.length) return re.lastIndex;
            m = re.exec(buf);
        }
        return -1;
    }
    function tick() {
        if (r.timerId) { clearTimeout(r.timerId); r.timerId = 0; }
        if (r.rafId) { cancelAnimationFrame(r.rafId); r.rafId = 0; }
        // discard() 取消已排队的回调并断开 host；若回调已经进入队列，直接失效。
        if (!r.active || !r.host) return;
        var more = false;
        try {
            var guard = 0;
            while (guard++ < 8) {
                if (r.inFence) {
                    var closeAt = findFenceClose(r.buf, r.fenceFrom, r.fenceMarker);
                    if (closeAt < 0) {
                        // 未闭合：常驻 code 以文本节点追加新增内容（O(delta)，不重建 DOM）
                        if (r.buf.length > r.fenceConsumed) {
                            r.fenceCode.appendChild(document.createTextNode(r.buf.slice(r.fenceConsumed)));
                            r.fenceConsumed = r.buf.length;
                        }
                        break;
                    }
                    // 闭合：整块渲染归入 stable，移除常驻 pre
                    var seg = r.buf.slice(r.fenceStart, closeAt);
                    if (r.fencePre && r.fencePre.parentNode) r.fencePre.parentNode.removeChild(r.fencePre);
                    r.fencePre = null; r.fenceCode = null;
                    ensureTail();
                    r.tailEl.innerHTML = '';
                    r.tailEl.insertAdjacentHTML('beforebegin', mdParse(seg));
                    r.stableLen = closeAt;
                    r.inFence = false;
                    continue;
                }
                var rem = r.buf.slice(r.stableLen);
                if (!rem) break;
                var open = findFenceOpen(rem);
                var lexSrc = open ? rem.slice(0, open.index) : rem;
                var tokens = null;
                if (lexSrc && typeof marked !== 'undefined') {
                    try { tokens = marked.lexer(lexSrc); } catch (e) { tokens = null; }
                } else if (lexSrc) tokens = null;
                else tokens = [];
                if (!tokens) {
                    // lexer 异常兜底：尾部整体渲染，不推进 stable
                    ensureTail();
                    r.tailEl.innerHTML = mdParse(rem);
                    break;
                }
                var commit = 0;
                if (open) commit = tokens.length;
                else if (tokens.length) commit = (tokens[tokens.length - 1].type === 'space') ? tokens.length : tokens.length - 1;
                if (commit > 0) {
                    var raw = '';
                    for (var i = 0; i < commit; i++) {
                        if (tokens[i].raw == null) { raw = ''; commit = 0; break; }
                        raw += tokens[i].raw;
                    }
                    if (commit > 0) {
                        ensureTail();
                        r.tailEl.insertAdjacentHTML('beforebegin', mdParse(raw));
                        r.stableLen += raw.length;
                        // 提交进 stable 后必须清空 tail：tail 里画的是「上一帧的未提交尾部」，
                        // 该内容此刻已随 raw 落入 stable。若本轮 commit 覆盖了全部 token
                        // （如正文以空行 \n\n 收尾，末 token 为 space 走 tokens.length 全提交），
                        // 循环下一轮 rem 为空即 break，L573 的空 tail 清理又因 tail 非空不成立，
                        // 于是 stable 一份完整 + tail 一份缺尾并列显示 → 正文重复。
                        r.tailEl.innerHTML = '';
                        continue;
                    }
                }
                if (open) {
                    // 进入围栏流式态：常驻 pre/code，开启行之后为正文起点
                    ensureTail();
                    r.tailEl.innerHTML = '';
                    r.inFence = true;
                    r.fenceMarker = open.marker;
                    r.fenceStart = r.stableLen + open.index;
                    r.fenceFrom = r.fenceStart + open.headLen;
                    var bodyStart = r.fenceFrom;
                    if (r.buf.charAt(bodyStart) === '\n') bodyStart++;
                    r.fenceConsumed = bodyStart;
                    r.fencePre = document.createElement('pre');
                    r.fenceCode = document.createElement('code');
                    var lang = open.lang.split(/\s+/)[0];
                    if (lang) r.fenceCode.className = 'language-' + lang.replace(/[^\w+#.-]/g, '');
                    r.fencePre.appendChild(r.fenceCode);
                    r.tailEl.appendChild(r.fencePre);
                    continue;
                }
                // 无围栏：tail = 未提交的最后一个 token（极小，每帧重建无感知）
                ensureTail();
                if (commit < tokens.length) {
                    var tailRaw = '';
                    for (var t2 = commit; t2 < tokens.length; t2++) tailRaw += (tokens[t2].raw || '');
                    r.tailEl.innerHTML = tailRaw.trim() ? mdParse(tailRaw) : '';
                } else r.tailEl.innerHTML = '';
                break;
            }
            more = guard >= 8;
        } catch (e) {
            try { ensureTail(); r.tailEl.innerHTML = mdEscape(r.buf.slice(r.stableLen)); } catch (e2) {}
        }
        // 空 tail 包裹层当帧移除：避免残留空 div 抢占 :last-child，使流式态外边距与全量渲染收敛一致
        if (!r.inFence && r.tailEl && !r.tailEl.firstChild) {
            if (r.tailEl.parentNode) r.tailEl.parentNode.removeChild(r.tailEl);
            r.tailEl = null;
        }
        if (more) schedule();
        if (r.afterRender) { try { r.afterRender(); } catch (e3) {} }
    }
    r.append = function (text) {
        if (!text || !r.host) return;
        if (!r.active) {
            r.active = true;
            if (r.host.firstChild) r.host.innerHTML = '';
            r.tailEl = null; r.stableLen = 0; r.inFence = false; r.buf = '';
        }
        r.buf += text;
        schedule();
    };
    r.replace = function (text) {
        // discard() 会把 host 置空；迟到的异步快照只能丢弃，不能再触碰旧 DOM。
        if (!r.host) return;
        r.active = true;
        r.host.innerHTML = '';
        r.tailEl = null; r.fencePre = null; r.fenceCode = null;
        r.stableLen = 0; r.inFence = false;
        r.buf = text || '';
        if (r.buf) schedule();
    };
    r.finish = function () {
        if (r.timerId) { clearTimeout(r.timerId); r.timerId = 0; }
        if (r.rafId) { cancelAnimationFrame(r.rafId); r.rafId = 0; }
        if (!r.active) return;
        r.active = false;
        r.host.innerHTML = mdParse(r.buf);
        r.tailEl = null; r.fencePre = null; r.fenceCode = null;
        r.stableLen = r.buf.length; r.inFence = false;
        // 收尾后释放全文缓冲：此时内容已全量渲染进 host.innerHTML，且权威复制源是
        // .md-content 上的 data-md-raw 属性， buf 自身不再被读取。不释放的话，每个流式渲染过的
        // 元素都会随 _streamMd 永久携带一份正文原文副本（与已渲染 HTML 重复存储）。
        // 安全性：append() 在 !active 时走重置分支（ buf='' 后重新累加），replace() 直接整体赋值，
        // 二者均不依赖 finish() 后的旧 buf；重复调用 finish() 被 !active 守卫直接返回。
        // 注意：dispose() 仍须保留 buf（其语义是「可能还要 finish() 收尾」），此处不得上移。
        r.buf = '';
        r.stableLen = 0;
    };
    r.dispose = function () {
        // 仅取消挂起帧与回调；保留 active/buf，保证 dispose 后仍可 finish() 全量收尾
        if (r.timerId) { clearTimeout(r.timerId); r.timerId = 0; }
        if (r.rafId) { cancelAnimationFrame(r.rafId); r.rafId = 0; }
        r.afterRender = null;
    };
    r.discard = function () {
        // 与 dispose 有意区分：discard 用于 DOM/会话被淘汰，绝不允许后续 finish/回调
        // 再抓住旧宿主；正常收尾仍必须使用 dispose() + finish()。
        if (r.timerId) { clearTimeout(r.timerId); r.timerId = 0; }
        if (r.rafId) { cancelAnimationFrame(r.rafId); r.rafId = 0; }
        r.active = false;
        r.buf = '';
        r.stableLen = 0;
        r.inFence = false;
        r.fenceMarker = '';
        r.fenceStart = 0;
        r.fenceFrom = 0;
        r.fenceConsumed = 0;
        r.afterRender = null;
        r.host = null;
        r.tailEl = null;
        r.fencePre = null;
        r.fenceCode = null;
    };
    return r;
}
function getStreamMd(el) {
    if (!el._streamMd) el._streamMd = createStreamMd(el);
    return el._streamMd;
}
/* 处置会话级流式渲染器（取消挂起帧；不改动 DOM）。会话切换/删除/流收尾时调用。 */
function disposeSessionStreamMd(sess) {
    if (!sess) return;
    if (sess.currentBubbleEl && sess.currentBubbleEl._streamMd) sess.currentBubbleEl._streamMd.dispose();
    if (sess.thinkingBodyMdEl && sess.thinkingBodyMdEl._streamMd) sess.thinkingBodyMdEl._streamMd.dispose();
    if (sess.agentStates) {
        for (var k in sess.agentStates) {
            var st = sess.agentStates[k];
            if (st && st.currentBubbleEl && st.currentBubbleEl._streamMd) st.currentBubbleEl._streamMd.dispose();
            if (st && st.thinkingBodyMdEl && st.thinkingBodyMdEl._streamMd) st.thinkingBodyMdEl._streamMd.dispose();
        }
    }
}
/* 会话 DOM 被淘汰/删除时使用：与 dispose 的「仍可 finish」语义严格分离。 */
function discardSessionStreamMd(sess) {
    if (!sess) return;
    var seen = [];
    function discardEl(el) {
        var md = el && el._streamMd;
        if (!md || seen.indexOf(md) >= 0) return;
        seen.push(md);
        if (typeof md.discard === 'function') md.discard();
        else if (typeof md.dispose === 'function') md.dispose();
        if (el._streamMd === md) el._streamMd = null;
    }
    /* Walk every retained element, not just the current stream pointer. Replay
       clears that pointer at each turn, but old completed DOM still carried its
       renderer and duplicate source buffer after the session was evicted. */
    var root = sess.renderTarget || sess.container;
    if (root && root.querySelectorAll) {
        var all = root.querySelectorAll('*');
        for (var i = 0; i < all.length; i++) discardEl(all[i]);
    }
    if (sess._gateBufferRebuildTemp && sess._gateBufferRebuildTemp.querySelectorAll) {
        var pending = sess._gateBufferRebuildTemp.querySelectorAll('*');
        for (var j = 0; j < pending.length; j++) discardEl(pending[j]);
    }
    discardEl(sess.currentBubbleEl);
    discardEl(sess.thinkingBodyMdEl);
    if (sess.agentStates) {
        for (var k in sess.agentStates) {
            var st = sess.agentStates[k];
            if (!st) continue;
            discardEl(st.currentBubbleEl);
            discardEl(st.thinkingBodyMdEl);
        }
    }
}
/* 仅在会话 DOM 淘汰/删除时调用。显式预览开关仍由 toggleHtmlPreview 自己控制。 */
function disposePreviewIframes(containerOrSess) {
    var container = containerOrSess && containerOrSess.container
        ? containerOrSess.container : containerOrSess;
    if (!container || typeof container.querySelectorAll !== 'function') return;
    var frames = container.querySelectorAll('iframe');
    for (var i = 0; i < frames.length; i++) {
        var frame = frames[i];
        try { frame.srcdoc = ''; } catch (e) {}
        try { frame.removeAttribute('src'); } catch (e2) {}
        if (frame.parentNode) frame.parentNode.removeChild(frame);
    }
    var wraps = container.querySelectorAll('.html-preview-frame-wrap');
    for (var j = 0; j < wraps.length; j++) {
        if (wraps[j].parentNode) wraps[j].parentNode.removeChild(wraps[j]);
    }
}
window.discardSessionStreamMd = discardSessionStreamMd;
window.disposePreviewIframes = disposePreviewIframes;
/*STREAMMD-END*/

/* ===== Highlight.js ===== */
function highlightCodeBlocks(container) {
    if (!container || typeof hljs === 'undefined') return;
    var blocks = $(container).find('pre code:not([data-hljs-collected]):not(.language-mermaid)');
    if (blocks.length === 0) return;
    blocks.each(function() { this.dataset.hljsCollected = 'true'; });
    
    // 分片高亮：当代码块数量较多时，分帧处理以避免阻塞
    var HLJS_CHUNK_SIZE = 10; // 每帧处理 10 个代码块
    var idx = 0;
    var total = blocks.length;
    
    function highlightChunk() {
        var end = Math.min(idx + HLJS_CHUNK_SIZE, total);
        for (; idx < end; idx++) {
            var block = blocks[idx];
            if (block && !block.dataset.hljsHighlighted) {
                block.dataset.hljsHighlighted = 'true';
                try { hljs.highlightElement(block); } catch(e) {}
            }
        }
        if (idx < total) {
            requestAnimationFrame(highlightChunk);
        }
    }
    
    // 代码块少于阈值时直接同步处理，避免不必要的分片开销
    if (total <= HLJS_CHUNK_SIZE) {
        highlightChunk();
    } else {
        requestAnimationFrame(highlightChunk);
    }
}

/* ===== Mermaid（按需加载）=====
   mermaid.min.js 约 3.2MB（含 katex/cytoscape/langium 等），解析+常驻内存约 25-40MB，
   而绝大多数对话不含 mermaid 图表 —— 原先在 index.html 同步 <script> 无条件加载是纯浪费。
   改为：processMermaidBlocks 发现确有 .language-mermaid 代码块时才注入脚本。
   脚本末尾会设置 globalThis.mermaid，故 onload 后即可直接使用。 */
var __mermaidState = 0;   // 0=未加载 1=加载中 2=已就绪 3=加载失败
var __mermaidQueue = [];

function __mermaidLoad(cb) {
    if (__mermaidState === 2) { cb(window.mermaid); return; }
    if (__mermaidState === 3) { cb(null); return; }
    __mermaidQueue.push(cb);
    if (__mermaidState === 1) return;
    __mermaidState = 1;

    var s = document.createElement('script');
    s.src = '/js/mermaid.min.js';
    s.async = true;
    s.onload = function () {
        __mermaidState = (typeof window.mermaid !== 'undefined') ? 2 : 3;
        if (__mermaidState === 2) {
            // 原先在 app-ui.js 顶层执行的初始化，移到加载完成时（主题取当前值，与 applyTheme 一致）
            window.mermaid.initialize(mermaidInitOptions());
        }
        __mermaidFlush();
    };
    s.onerror = function () { __mermaidState = 3; __mermaidFlush(); };
    document.head.appendChild(s);
}

function __mermaidFlush() {
    var q = __mermaidQueue;
    __mermaidQueue = [];
    var m = (__mermaidState === 2) ? window.mermaid : null;
    for (var i = 0; i < q.length; i++) {
        try { q[i](m); } catch (e) { console.error('[mermaid] 回调异常', e); }
    }
}

function processMermaidBlocks(container) {
    if (!container) return;
    var blocks = container.querySelectorAll('pre code.language-mermaid:not([data-mermaid-processed])');
    if (blocks.length === 0) return;

    // 同步打标记：流式渲染会高频重入，避免同一批块被重复排队（加载失败时也不会无限重试）
    var pending = [];
    for (var i = 0; i < blocks.length; i++) {
        var codeEl = blocks[i];
        codeEl.setAttribute('data-mermaid-processed', 'true');
        if (codeEl.textContent.trim()) pending.push(codeEl);
    }
    if (pending.length === 0) return;

    __mermaidLoad(function (mermaid) {
        // 加载失败：保留原 <pre> 代码块，降级为纯文本展示（不做 DOM 替换）
        if (!mermaid || !mermaid.run) return;

        var nodes = [];
        for (var j = 0; j < pending.length; j++) {
            var codeEl = pending[j];
            var preEl = codeEl.parentNode;
            // 首次加载期间容器可能已被重渲染/移除，替换已脱离文档的节点会抛错
            if (!preEl || !preEl.parentNode) continue;

            var div = document.createElement('div');
            div.id = 'm-' + Date.now().toString(36) + '-' + Math.random().toString(36).substr(2, 8);
            div.className = 'mermaid-svg';
            div.style.cssText = 'text-align:center;padding:10px 0;overflow-x:auto;';
            div.textContent = codeEl.textContent.trim();
            preEl.parentNode.replaceChild(div, preEl);
            nodes.push(div);
        }

        if (nodes.length > 0) {
            mermaid.run({ nodes: nodes, suppressErrors: true }).catch(function () {});
        }
    });
}

function applyHljsTheme(theme) {
    var $lightLink = $('#hljs-light-theme');
    var $darkLink = $('#hljs-dark-theme');
    if (!$lightLink.length || !$darkLink.length) return;
    if (theme === 'dark') {
        $lightLink.prop('disabled', true).prop('media', 'not all');
        $darkLink.prop('disabled', false).prop('media', 'all');
    } else {
        $darkLink.prop('disabled', true).prop('media', 'not all');
        $lightLink.prop('disabled', false).prop('media', 'all');
    }
}

/* ===== Theme =====
   明暗为三态模式：system | light | dark，存 localStorage 'chat-theme-mode'；
   'chat-theme' 只存「解析后的值」，兼容旧版本读取与 index.html 首帧预置（防闪烁）。
   强调色预设存 'chat-accent'（teal|graphite|clay|sky|indigo），映射到 body[data-accent]。
   首帧由 index.html <body> 顶部内联脚本按同一规则预置；这里再读一次作为常规初始化，幂等。 */
var THEME_MODE_KEY = 'chat-theme-mode';
var THEME_ACCENT_KEY = 'chat-accent';
var THEME_ACCENTS = ['graphite', 'teal', 'clay', 'sky', 'indigo'];

function resolveSystemTheme() {
    return (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
}

function getThemeMode() {
    var m = localStorage.getItem(THEME_MODE_KEY);
    if (m === 'system' || m === 'light' || m === 'dark') return m;
    // 旧版本迁移：'chat-theme' 里只有解析值，视为用户曾显式选择
    var t = localStorage.getItem('chat-theme');
    return (t === 'dark' || t === 'light') ? t : 'system';
}

function getAccent() {
    var a = localStorage.getItem(THEME_ACCENT_KEY);
    return THEME_ACCENTS.indexOf(a) >= 0 ? a : 'graphite';
}

/* Mermaid 初始化参数：主题底座 + 从 CSS token 取色的 themeVariables，
   使图表跟随应用主题与强调色（此前用官方 default/dark 预设，与主题完全脱钩）。 */
function mermaidInitOptions() {
    var dark = currentTheme === 'dark';
    var cs = getComputedStyle(document.body);
    function tok(name, fb) {
        var v = cs.getPropertyValue(name);
        return (v && v.trim()) ? v.trim() : fb;
    }
    return {
        startOnLoad: false,
        theme: dark ? 'dark' : 'default',
        securityLevel: 'loose',
        fontFamily: 'var(--font-sans)',
        themeVariables: {
            primaryColor: tok('--accent-light', dark ? '#2a2a2e' : '#ececee'),
            primaryTextColor: tok('--text-primary', dark ? '#e4e4e7' : '#18181b'),
            primaryBorderColor: tok('--border-input', dark ? '#3f3f46' : '#d4d4d8'),
            secondaryColor: tok('--bg-hover', dark ? '#232327' : '#f2f2f3'),
            tertiaryColor: tok('--bg-main', dark ? '#17171a' : '#ffffff'),
            lineColor: tok('--text-secondary', dark ? '#8f8f96' : '#71717a'),
            textColor: tok('--text-primary', dark ? '#e4e4e7' : '#18181b')
        }
    };
}

var currentTheme = getThemeMode() === 'system' ? resolveSystemTheme() : getThemeMode();
$('body').attr('data-theme', currentTheme);
$('body').attr('data-accent', getAccent());
applyHljsTheme(currentTheme);

/* ===== Mermaid Init =====
   已移至 __mermaidLoad 的 onload 回调（按需加载后才初始化），此处不再预初始化。 */

// 启动时从后端同步主题：仅当本地无任何记录（如清空 localStorage）时兜底恢复；
// 有本地记录时以本地为准，避免后端镜像值覆盖用户的 system 模式选择。
// 桌面端延后到后端就绪再拉，避免冷启动期占用连接；此前已由上面的 localStorage 值先行生效，无闪烁。
__whenBackendReady(function () {
    if (localStorage.getItem(THEME_MODE_KEY) || localStorage.getItem('chat-theme')) return;
    $.get('/web/settings/general', function(resp) {
        if (resp.code === 200 && resp.data && resp.data.darkMode != null) {
            applyTheme(resp.data.darkMode ? 'dark' : 'light');
        }
    });
});

// system 模式跟随 OS 明暗实时切换
if (window.matchMedia) {
    var __sysThemeMq = window.matchMedia('(prefers-color-scheme: dark)');
    var __onSysThemeChange = function () {
        if (getThemeMode() === 'system') applyTheme(resolveSystemTheme(), { mirror: false });
    };
    if (__sysThemeMq.addEventListener) __sysThemeMq.addEventListener('change', __onSysThemeChange);
    else if (__sysThemeMq.addListener) __sysThemeMq.addListener(__onSysThemeChange);
}

/**
 * 应用解析后的明暗主题。
 * @param {'light'|'dark'} theme
 * @param {{mirror?:boolean}} [opts] mirror=false 时不向后端回写 darkMode 镜像
 *   （system 跟随 OS 的高频切换不回写，避免请求噪音；后端值仅作冷启动兜底）
 */
function applyTheme(theme, opts) {
    opts = opts || {};
    currentTheme = theme;
    $('body').attr('data-theme', theme);
    localStorage.setItem('chat-theme', theme);
    applyHljsTheme(theme);
    // 仅在 mermaid 已按需加载后才重设主题；未加载时不触发加载（加载后会读 currentTheme 自行初始化）
    if (__mermaidState === 2 && typeof window.mermaid !== 'undefined') {
        window.mermaid.initialize(mermaidInitOptions());
    }
    if (typeof window.__refreshMonacoTheme === 'function') window.__refreshMonacoTheme();
    document.dispatchEvent(new CustomEvent('theme:changed', { detail: { theme: theme, mode: getThemeMode() } }));
    if (opts.mirror !== false) {
        $.ajax({ url: '/web/settings/general/save', method: 'POST', data: JSON.stringify({ darkMode: theme === 'dark' }), contentType: 'application/json', dataType: 'json' });
    }
}

/** 切换明暗模式（system|light|dark）并持久化 */
function applyThemeMode(mode) {
    localStorage.setItem(THEME_MODE_KEY, mode);
    applyTheme(mode === 'system' ? resolveSystemTheme() : mode);
}

/** 切换强调色预设并持久化 */
function applyAccent(name) {
    if (THEME_ACCENTS.indexOf(name) < 0) return;
    localStorage.setItem(THEME_ACCENT_KEY, name);
    $('body').attr('data-accent', name);
    document.dispatchEvent(new CustomEvent('accent:changed', { detail: { accent: name } }));
}

window.__themeApi = {
    applyTheme: applyTheme,
    applyThemeMode: applyThemeMode,
    applyAccent: applyAccent,
    getThemeMode: getThemeMode,
    getAccent: getAccent,
    resolveSystemTheme: resolveSystemTheme,
    accents: THEME_ACCENTS
};

/* 「自动化 / 技能」均为独立主视图，不再走设置浮层 */
$(document).on('click', '#automationNavBtn', function() {
    if (typeof window.openAutomation === 'function') window.openAutomation();
});
$(document).on('click', '#skillsNavBtn', function() {
    if (typeof window.openSkills === 'function') window.openSkills();
});
$(document).on('click', '#usageNavBtn', function() {
    if (typeof window.openUsage === 'function') window.openUsage();
});
$(document).on('click', '#modelConfigNavBtn', function() {
    if (typeof window.openModelSettings === 'function') window.openModelSettings();
});

/* ===== View Switch ===== */
function switchToChatMode() {
    // 离开欢迎页前先 stash 欢迎页附件草稿：随后的 setActiveSession 草稿交换会把
    // pendingFiles 存进临时会话 draftFiles 孤儿化（见 app-base.js welcomeDraftFiles 注释）
    if (typeof stashWelcomeDraftFiles === 'function') stashWelcomeDraftFiles();
    // 自动化视图占据主区时，即便 inChatMode 仍为 true 也必须走完整恢复流程，
    // 否则 chatView 拿不回 .active（防御未来又出现只改 DOM 不同步标志的入口）
    var fromAutomation = (typeof window.isAutomationOpen === 'function') && window.isAutomationOpen();
    var fromSkills = (typeof window.isSkillsOpen === 'function') && window.isSkillsOpen();
    var fromUsage = (typeof window.isUsageOpen === 'function') && window.isUsageOpen();
    var fromModelSettings = (typeof window.isModelSettingsOpen === 'function') && window.isModelSettingsOpen();
    if (typeof window.closeAutomation === 'function') window.closeAutomation();
    if (typeof window.closeSkills === 'function') window.closeSkills();
    if (typeof window.closeModelSettings === 'function') window.closeModelSettings();
    if (typeof window.closeMemoryView === 'function') window.closeMemoryView();
    if (typeof window.closeUsage === 'function') window.closeUsage();
    if (inChatMode && !fromAutomation && !fromSkills && !fromModelSettings && !fromUsage) return;
    inChatMode = true;
    $(welcomeView).hide();
    $(chatView).addClass('active');
    // 清除可能残留的加载按钮，避免旧会话的按钮在新视图里闪现
    if (messagesWrap) $(messagesWrap).find('.chat-load-more-wrapper').remove();
    chatInput.focus();
}
function switchToWelcomeMode() {
    // 仍在欢迎页上下文时（含技能/自动化等覆盖视图返回、欢迎页上直接点新建对话），
    // pendingFiles 还挂着欢迎页附件，须在 setActiveSession 草稿交换前 stash 进槽
    if (!inChatMode && typeof stashWelcomeDraftFiles === 'function') stashWelcomeDraftFiles();
    if (typeof window.closeAutomation === 'function') window.closeAutomation();
    if (typeof window.closeSkills === 'function') window.closeSkills();
    if (typeof window.closeModelSettings === 'function') window.closeModelSettings();
    if (typeof window.closeMemoryView === 'function') window.closeMemoryView();
    if (typeof window.closeUsage === 'function') window.closeUsage();
    inChatMode = false;
    // 欢迎页文本草稿保留：输入框是常驻 DOM，hide/show 不丢值，此处不再无条件清空
    // （该清空曾是「主页输入切页再回来就丢」的唯一根因）；已发送内容在发送时由
    // clearInput(fromWelcome) 清掉，不会复活。
    if (typeof forgetActiveSession === 'function') forgetActiveSession();
    SESSION_ID = (typeof newSessionId === 'function') ? newSessionId() : ('work-' + Date.now().toString(36));
    // 新会话落盘跟随工作空间选择（getSessionCwd→X-Session-Cwd）：选了工作空间即落该项目区。
    // 此时若历史视图停在「全局」，新会话发完首条消息不会出现在当前列表（全局视图只扫安装目录），
    // 须联动切回「项目」视图保证新建会话可见。无工作空间时视图恒为全局（effective 回退），无需处理。
    if (window.appMode !== 'code' && window.currentChatWorkspace
            && typeof effectiveHistoryScope === 'function'
            && effectiveHistoryScope() !== 'project'
            && typeof setHistoryScope === 'function') {
        setHistoryScope('project'); // 内部会重载列表，保证侧栏内容与视图一致
    }
    // 先把当前对话已选的模型/思考档位继承给新会话（写缓存），再激活，
    // 否则 setActiveSession→refreshSessionModel 会拉后端默认把选择冲掉。
    if (typeof inheritSelectionToSession === 'function') inheritSelectionToSession(SESSION_ID);
    setActiveSession(SESSION_ID);
    $(welcomeView).show();
    $(chatView).removeClass('active');
    // 欢迎页会隐藏整个聊天区；监控抽屉则不同，聊天仍在屏幕上，不能释放。
    if (typeof evictInactiveSessions === 'function') evictInactiveSessions();
    welcomeInput.focus();
    // Reset model UI to new session
    if (typeof modelsLoaded !== 'undefined' && modelsLoaded) renderModelUI();
    // 切欢迎页时清空附件预览，避免跨视图残留
    if (typeof clearAttachmentPreview === 'function') clearAttachmentPreview();
    // 恢复欢迎页附件草稿：须在 setActiveSession / clearAttachmentPreview 之后，
    // 否则刚恢复的附件会被会话草稿交换再次清空
    if (typeof restoreWelcomeDraftFiles === 'function') restoreWelcomeDraftFiles();

    // 欢迎页活跃热力图：回欢迎页时刷新一次（会话数据可能刚变化）
    if (typeof window.refreshWelcomeActivity === 'function') window.refreshWelcomeActivity();
}

/* ===== Auto-resize ===== */
$(welcomeInput).on('input', function() { autoResize(this); });
/* 问答挂起期，主输入框也是合法的作答入口（打字 Enter 会记为当前题答案），
   故这里打字需联动问答卡底部按钮（「跳过」→「下一步/发送」），否则用户填了字却看到
   一个写着「跳过」的按钮。实现侧只改按钮 textContent，不重建卡片，不干扰输入。 */
$(chatInput).on('input', function() {
    autoResize(this);
    if (typeof window.refreshQuestionSubmitLabel === 'function') window.refreshQuestionSubmitLabel();
});

/* ===== Input box height drag adjustment (top drag bar: min = current default height, max = 320px, double-click to restore) ===== */
var INPUT_RESIZE_MAX = 320;
function initInputResizeHandle(handle, textarea) {
    if (!handle || !textarea) return;
    var dragging = false, startY = 0, startH = 0;
    // The container has transition:all, and during dragging the outer frame lags 250ms behind the textarea's height, causing visual desync;
    // during dragging, temporarily disable the container's transition via .resizing (restored on mouseup).
    var box = textarea.closest('.input-box, .welcome-input-box, .git-commit-bar');
    handle.addEventListener('mousedown', function (e) {
        if (e.button !== 0) return;
        e.preventDefault();
        dragging = true;
        startY = e.clientY;
        startH = textarea.offsetHeight;
        handle.classList.add('dragging');
        if (box) box.classList.add('resizing');
        document.body.style.cursor = 'ns-resize';
        document.body.style.userSelect = 'none';
    });
    document.addEventListener('mousemove', function (e) {
        if (!dragging) return;
        // Dragging upward (clientY decreases) increases the height
        var minH = parseFloat(getComputedStyle(textarea).minHeight) || textarea.offsetHeight;
        var h = Math.max(minH, Math.min(INPUT_RESIZE_MAX, startH + (startY - e.clientY)));
        textarea._manualH = h;
        textarea.style.height = h + 'px';
        // 解除 CSS max-height 限制（如 git 提交框 80px），双击恢复时清除内联 maxHeight 回 CSS 约束
        textarea.style.maxHeight = 'none';
    });
    document.addEventListener('mouseup', function () {
        if (!dragging) return;
        dragging = false;
        handle.classList.remove('dragging');
        if (box) box.classList.remove('resizing');
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
    });
    handle.addEventListener('dblclick', function () {
        textarea._manualH = 0;
        textarea.style.maxHeight = '';
        autoResize(textarea);
    });
}
initInputResizeHandle(document.querySelector('.welcome-input-box .input-resize-handle'), welcomeInput);
initInputResizeHandle(document.querySelector('.input-box .input-resize-handle'), chatInput);
window.initInputResizeHandle = initInputResizeHandle;

/* ===== Voice Input (Web Speech API) - 按住说话（类似微信） ===== */
var SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
var recognition = null;
var voiceRecording = false;
var voiceTargetInput = null; // 当前语音目标 textarea
var voiceBaseText = '';      // 开始录音时 textarea 已有文本
var voiceFinalTranscript = ''; // 累计的最终识别文本

var welcomeVoiceBtn = $('#welcomeVoiceBtn');
var chatVoiceBtn = $('#chatVoiceBtn');

var voiceRafPending = false; // 限制 DOM 更新频率

function initVoice() {
    if (!SpeechRecognition) return; // 浏览器不支持
    // 桌面端（Electron）降级：Web Speech API 依赖 Chrome/Edge 内置的 Google 语音服务，
    // Electron（开源 Chromium）没有该服务端点，start() 必然失败。故桌面端不显示语音按钮。
    if (window.__GOURD_IPC__ && window.__GOURD_IPC__.isDesktop) return;
    recognition = new SpeechRecognition();
    recognition.lang = 'zh-CN';
    recognition.continuous = true; // 按住期间持续识别
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    recognition.onresult = function(event) {
        var interimTranscript = '';
        var finalTranscript = '';
        for (var i = event.resultIndex; i < event.results.length; i++) {
            var transcript = event.results[i][0].transcript;
            if (event.results[i].isFinal) {
                finalTranscript += transcript;
            } else {
                interimTranscript += transcript;
            }
        }
        // 累积最终结果
        if (finalTranscript) {
            voiceFinalTranscript += finalTranscript;
        }
        // 用 RAF 节流 DOM 更新，避免频繁重绘拖慢感知
        if (!voiceRafPending && voiceTargetInput) {
            voiceRafPending = true;
            requestAnimationFrame(function() {
                voiceRafPending = false;
                if (voiceTargetInput) {
                    voiceTargetInput.value = voiceBaseText + voiceFinalTranscript + interimTranscript;
                    autoResize(voiceTargetInput);
                }
            });
        }
    };

    recognition.onerror = function(event) {
        // no-speech 和 aborted 是正常情况，不需要提示和停止
        if (event.error === 'no-speech' || event.error === 'aborted') {
            return;
        }

        stopVoiceRecording();

        if (event.error === 'not-allowed') {
            showToast(GourdI18n.t('ui.mic_permission_denied'), 'error');
        } else if (event.error === 'audio-capture') {
            showToast(GourdI18n.t('ui.mic_not_detected'), 'error');
        } else if (event.error === 'network') {
            showToast(GourdI18n.t('ui.voice_network_error'), 'error');
        } else {
            showToast(GourdI18n.t('ui.voice_error', [event.error]), 'error');
        }
    };

    recognition.onend = function() {
        // 如果还在按住状态（voiceRecording），自动重启继续识别
        if (voiceRecording) {
            try {
                recognition.start();
            } catch(e) {
                stopVoiceRecording();
            }
        } else {
            stopVoiceRecording();
        }
    };

    // 显示语音按钮
    welcomeVoiceBtn.removeClass('hidden');
    chatVoiceBtn.removeClass('hidden');
}

function startVoiceRecording(inputEl) {
    if (!recognition) return;
    if (voiceRecording) return;

    voiceTargetInput = inputEl;
    voiceBaseText = inputEl.value;
    voiceFinalTranscript = '';
    voiceRecording = true;

    // 强制停止旧实例，避免 InvalidStateError
    try {
        recognition.stop();
    } catch(e) {
        // 忽略停止错误
    }

    // 短暂延迟后启动，确保旧实例完全停止
    setTimeout(function() {
        if (!voiceRecording) return; // 用户已经松开了
        try {
            recognition.start();
        } catch(e) {
            voiceRecording = false;
            var btn = (inputEl === welcomeInput) ? welcomeVoiceBtn : chatVoiceBtn;
            btn.removeClass('recording');
            showToast(GourdI18n.t('ui.voice_start_failed', [e.message]), 'error');
        }
    }, 100);

    // 更新按钮状态
    var btn = (inputEl === welcomeInput) ? welcomeVoiceBtn : chatVoiceBtn;
    btn.addClass('recording');

}

function stopVoiceRecording() {
    if (!voiceRecording && !recognition) return;
    voiceRecording = false;
    try { if (recognition) recognition.stop(); } catch(e) {}

    // 更新按钮状态
    welcomeVoiceBtn.removeClass('recording');
    chatVoiceBtn.removeClass('recording');


    // 保留识别到的文本，重置基线以便下次追加
    if (voiceTargetInput) {
        voiceBaseText = voiceTargetInput.value;
    }
    voiceFinalTranscript = '';
    voiceTargetInput = null;
}

// --- 按住说话：按下开始录音，松开结束（类似微信） ---
function bindVoiceHold(btn, inputEl) {
    // 鼠标：按下开始，松开结束
    btn.on('mousedown', function(e) {
        e.preventDefault();
        startVoiceRecording(inputEl);
    });
    btn.on('mouseup', function(e) {
        e.preventDefault();
        stopVoiceRecording();
    });
    btn.on('mouseleave', function() {
        if (voiceRecording) stopVoiceRecording();
    });

    // 触摸：按下开始，松开结束
    btn.on('touchstart', function(e) {
        e.preventDefault();
        startVoiceRecording(inputEl);
    });
    btn.on('touchend', function(e) {
        e.preventDefault();
        stopVoiceRecording();
    });
    btn.on('touchcancel', function() {
        if (voiceRecording) stopVoiceRecording();
    });
}

bindVoiceHold(welcomeVoiceBtn, welcomeInput);
bindVoiceHold(chatVoiceBtn, chatInput);

initVoice();

/* ===== Sidebar Search（分区搜索：对话区 / 工作空间区各一个框）=====
   2026-12 用户拍板：搜索框不再固定在侧栏顶部，改为点各自标题行的搜索按钮后
   在【本区块标题行下方】展示，只搜本区块内容；两框可同时开着、互不影响。
   开关与关键字的内存态归 app-history.js（它负责渲染搜索框节点），本模块只负责
   「按关键字就地过滤某个区块的 DOM」——不重建列表，输入时不丢焦点与光标。 */
(function() {
    var sidebar = $('.sidebar');

    /* 侧边栏收起功能已移除：清理历史遗留的 collapsed 状态，避免老用户被卡在收起态（已无展开按钮）。 */
    sidebar.removeClass('collapsed');
    try { localStorage.removeItem('sidebar-collapsed'); } catch (e) {}

    var historyList = $('#historyList');

    function sectionBox(id) {
        return historyList.find(id === 'recent' ? '.sidebar-recent' : '.sidebar-groups');
    }

    /* 恢复本区块：只清 inline display（交还给 CSS），不用 .show()。
       WHY：.show() 会给溢出行写 inline display:flex，把「溢出折叠」撑开（历史缺陷，
       由 app-history 的 syncWsGroupFilterVisibility 兜底清）；清 inline 则让折叠态、
       组折叠态都回到 CSS 说了算，两区块互不干扰（本区块恢复时另一区块可能仍在过滤）。 */
    function restoreSection($box) {
        if (!$box || !$box.length) return;
        $box.removeAttr('data-filtering');
        $box.find('.filter-hit').removeClass('filter-hit');
        $box.find('.sidebar-item, .proj-node, .proj-sessions, .ws-flat, .ws-group, .ws-group-global')
            .css('display', '');
    }

    function applySectionFilter(id) {
        var $box = sectionBox(id);
        if (!$box.length) return;
        var kw = (typeof window.sidebarSearchKw === 'function' ? window.sidebarSearchKw(id) : '').toLowerCase().trim();
        if (!kw) { restoreSection($box); return; }
        $box.attr('data-filtering', '1');
        // 逐项按标签过滤（会话行），filter-hit 记录命中供分组统计
        $box.find('.sidebar-item').each(function() {
            var label = $(this).find('.sidebar-item-label').text().toLowerCase();
            var hit = label.indexOf(kw) >= 0;
            $(this).toggleClass('filter-hit', hit).toggle(hit);
        });
        // 项目文件夹行：文件夹名命中或子会话命中则显示；折叠的项目在搜索时也露出命中会话
        $box.find('.proj-node').each(function() {
            var $node = $(this);
            var nameHit = $node.find('.proj-name').text().toLowerCase().indexOf(kw) >= 0;
            var $group = $node.next('.proj-sessions');
            var hasHit = $group.length > 0 && $group.find('.sidebar-item.filter-hit').length > 0;
            if ($group.length) {
                if (nameHit && !hasHit) {
                    // 文件夹名命中：展示其下全部会话
                    $group.find('.sidebar-item').addClass('filter-hit').show();
                    hasHit = true;
                }
                $group.toggle(hasHit);
            }
            $node.toggle(nameHit || hasHit);
        });
    }

    /* app-history.js 的输入委派按区块调用（只过滤那一个区块） */
    window.applySidebarSectionFilter = function(id) { applySectionFilter(id); };

    /* 列表重建（updateHistoryUI）后按当前关键字重新过滤，避免过滤态丢失；
       两个区块各自按自己的关键字重放，互不覆盖。 */
    window.reapplySidebarFilter = function() {
        applySectionFilter('recent');
        applySectionFilter('groups');
    };
})();

/* ===== Sidebar Resize ===== */
(function() {
    var $sidebar = $('.sidebar');
    var $handle = $('#sidebarResizeHandle');

    if (!$handle.length || !$sidebar.length) return;

    var SIDEBAR_MIN_WIDTH = 180;
    var SIDEBAR_MAX_WIDTH = 600;
    // 低于该宽度时给 .sidebar 加 .sidebar-narrow：「对话/项目」pill 隐藏文字只留图标，
    // 避免与右侧展开/搜索/清空按钮互相覆盖（阈值留出按钮总宽余量）。
    var NARROW_THRESHOLD = 280;
    var applyNarrowState = function(w) {
        $sidebar.toggleClass('sidebar-narrow', w < NARROW_THRESHOLD);
    };
    var currentWidth = function() { return $sidebar[0].offsetWidth; };

    // Init resize dragging
    (function initResize() {
        var isDragging = false;
        var startX = 0;
        var startWidth = 0;

        $handle.on('mousedown', function(e) {
            isDragging = true;
            startX = e.clientX;
            startWidth = $sidebar[0].offsetWidth;
            $handle.addClass('dragging');
            $(document.body).css({ cursor: 'col-resize', userSelect: 'none' });
            e.preventDefault();
        });

        $(document).on('mousemove', function(e) {
            if (!isDragging) return;
            var dx = e.clientX - startX;
            var newWidth = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, startWidth + dx));
            $sidebar.css('width', newWidth + 'px');
            applyNarrowState(newWidth);
            localStorage.setItem('sidebar-width', newWidth);
        });

        $(document).on('mouseup', function() {
            if (!isDragging) return;
            isDragging = false;
            $handle.removeClass('dragging');
            $(document.body).css({ cursor: '', userSelect: '' });
        });
    })();

    // Restore saved width
    (function restoreWidth() {
        var savedWidth = localStorage.getItem('sidebar-width');
        if (savedWidth) {
            var w = parseInt(savedWidth, 10);
            if (w >= SIDEBAR_MIN_WIDTH && w <= SIDEBAR_MAX_WIDTH) {
                $sidebar.css('width', w + 'px');
                applyNarrowState(w);
            } else {
                applyNarrowState(currentWidth());
            }
        }
    })();
})();

/* ===== Mobile Sidebar Drawer ===== */
(function() {
    var mobileMenuBtn = $('#mobileMenuBtn');
    var mobileOverlay = $('#mobileOverlay');
    var sidebar = $('.sidebar');
    if (!mobileMenuBtn.length || !sidebar.length) return;

    mobileMenuBtn.on('click', function() {
        sidebar.toggleClass('mobile-open');
        if (mobileOverlay.length) mobileOverlay.toggleClass('show');
    });

    if (mobileOverlay.length) {
        mobileOverlay.on('click', function() {
            sidebar.removeClass('mobile-open');
            mobileOverlay.removeClass('show');
        });
    }

    // Close sidebar when selecting a chat on mobile
    var sidebarList = $('.sidebar-list');
    if (sidebarList.length) {
        sidebarList.on('click', function(e) {
            var item = e.target.closest('.sidebar-item');
            if (item && window.innerWidth <= 768) {
                sidebar.removeClass('mobile-open');
                if (mobileOverlay.length) mobileOverlay.removeClass('show');
            }
        });
    }
})();

/* ===== Keyboard Shortcuts ===== */
$(document).on('keydown', function(e) {
    // Ctrl/Cmd + N: New chat
    if ((e.ctrlKey || e.metaKey) && e.key === 'n') {
        e.preventDefault();
        if (typeof newChatBtn !== 'undefined') newChatBtn.click();
    }
    // Ctrl/Cmd + K: 侧栏搜索（分区搜索框：已开着就聚焦，否则打开「对话」区的搜索框）
    if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        var opened = document.querySelector('.sidebar-section-search-input');
        if (opened) {
            opened.focus();
        } else if (typeof window.sidebarSearchToggle === 'function') {
            window.sidebarSearchToggle('recent');
        }
    }
    // Escape: close modals, lightbox
    if (e.key === 'Escape') {
        var $lightbox = $('.lightbox-overlay');
        if ($lightbox.length) $lightbox.remove();
    }
});

/* ===== 消息执行队列 UI ===== */
// 根据文件扩展名获取图标
function getFileIcon(fileName) {
    var ext = fileName.split('.').pop().toLowerCase();
    var iconMap = {
        'pdf': '📄', 'doc': '📝', 'docx': '📝', 'xls': '📊', 'xlsx': '📊',
        'ppt': '📽️', 'pptx': '📽️', 'zip': '📦', 'rar': '📦', '7z': '📦',
        'tar': '📦', 'gz': '📦', 'txt': '📃', 'csv': '📊', 'json': '📋',
        'xml': '📋', 'yaml': '⚙️', 'yml': '⚙️', 'md': '📑', 'java': '☕',
        'py': '🐍', 'js': '📜', 'ts': '📜', 'css': '🎨', 'html': '🌐',
        'c': '⚙️', 'cpp': '⚙️', 'h': '⚙️', 'go': '🔧', 'rs': '🦀',
        'sh': '💻', 'bat': '💻', 'ps1': '💻', 'sql': '🗄️', 'db': '🗄️'
    };
    return iconMap[ext] || '📎';
}

// ==================== 消息队列 UI 管理 ====================

// 全局队列处理状态
var _queueProcessing = {}; // { sessionId: boolean }

/* chip 行只承载任务与队列；快捷键说明已收敛到输入框 placeholder。 */
window._queueChipVisible = false;
var _queuePanelCollapsed = {}; // sessionId -> 用户是否显式收起；新队列出现时恢复默认展开
function updateChipWrapVisibility() {
    var $wrap = $('#chatTodoChipWrap');
    if (!$wrap.length) return;
    var visible = !!window._queueChipVisible || !!window._todoChipVisible;
    $wrap.css('display', visible ? 'flex' : 'none');
}
window.updateChipWrapVisibility = updateChipWrapVisibility;

/* 更新队列 chip 按钮（#chatQueueChip）显隐与 badge 计数 */
function updateQueueChip(queue) {
    var $chip = $('#chatQueueChip');
    if (!$chip.length) return;
    var count = (queue && queue.length) || 0;
    var $badge = $('#queueBadge');
    if ($badge.length) {
        $badge.text(count);
        $badge.css('display', count > 0 ? '' : 'none');
    }
    $chip.css('display', count > 0 ? '' : 'none');
    window._queueChipVisible = count > 0;
    updateChipWrapVisibility();
}

async function updateMessageQueueUI(opts) {
    if (!window.messageQueue) return;
    var sessionId = activeSessionId || SESSION_ID || 'chat-default';
    var force = !!(opts && opts.force);

    try {
        var queue = await window.messageQueue.getQueue(sessionId, force);
        queue = (queue || []).filter(function(item) {
            // 已提升为插话的行由对话区气泡呈现；留在执行队列会让用户以为还没发出。
            return !item || !item.originSteerId;
        });
        // 快速切会话时，旧请求不得把上一会话的列表/展开状态画进新会话。
        var renderedSessionId = activeSessionId || SESSION_ID || 'chat-default';
        if (renderedSessionId !== sessionId) return;

        if (!queue.length) delete _queuePanelCollapsed[sessionId];
        // 先更新 chip；默认展开只决定队列自身显隐，轮询不得反复关闭其他工具栏。
        updateQueueChip(queue);

        // chat 模式（对话视图）
        var $chatContainer = $('#message-queue-container');
        renderQueueContainer($chatContainer, '#message-queue-list', '#queue-count', queue, sessionId);

        // 欢迎页
        var $welcomeContainer = $('#welcome-message-queue-container');
        renderQueueContainer($welcomeContainer, '#welcome-message-queue-list', '#welcome-queue-count', queue, sessionId);
    } catch(e) {
        // 静默失败
    }
}

function renderQueueContainer($container, listSelector, countSelector, queue, sessionId) {
    if (!$container || !$container.length) return;
    if (!queue || queue.length === 0) {
        $container.hide();
        $container.find('.message-queue-list').empty();
        $container.find('.queue-count').text('');
    } else {
        // 有内容即默认展开；对话页记住用户显式收起，欢迎页始终展开。
        var isChatPanel = $container.attr('id') === 'message-queue-container';
        if (isChatPanel && _queuePanelCollapsed[sessionId]) $container.hide();
        else $container.show().removeClass('collapsed');
        var $list = $(listSelector);
        if ($list.length) {
            $list.empty();
            var isProcessing = _queueProcessing[sessionId] || false;

            queue.forEach(function(item, index) {
                var $item = $('<div>').addClass('queue-item').attr('data-index', index);

                var isDispatching = isProcessing && index === 0;
                if (isDispatching) $item.addClass('processing');

                var statusHtml = '';
                if (isDispatching) {
                    statusHtml = '<span class="queue-item-status processing"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></span>';
                }

                var contentHtml = '';
                if (item.content) {
                    contentHtml += '<span class="queue-item-text">' + escapeHtml(item.content) + '</span>';
                }

                var imagePaths = item.imagePaths || [];
                var filePaths = item.filePaths || [];
                if (imagePaths.length > 0 || filePaths.length > 0) {
                    contentHtml += '<span class="queue-item-attachments">';
                    // 图片先出加载占位，upgradeQueueThumbs 拉 meta 后升级为真实缩略图；
                    // 失败降级为「图 N」徽标（与旧版同观感）。
                    if (filePaths.length > 0) {
                        contentHtml += '<span class="queue-attach-badge">' + GourdI18n.t('queue.files', { n: filePaths.length }) + '</span>';
                    }
                    contentHtml += '</span>';
                }

                var sess = sessionMap[sessionId];
                var steerInFlight = !!(sess && sess._steerInflightItemIds
                    && item.queueItemId && sess._steerInflightItemIds[item.queueItemId]);
                var canSteer = !isDispatching && !item.originSteerId && sess && sess.isStreaming
                    && !!item.queueItemId && !steerInFlight
                    && !/^\s*\//.test(item.content || '');
                var actionHtml = canSteer
                    ? '<button type="button" class="queue-item-steer" title="' + escapeHtml(GourdI18n.t('queue.send_steer')) + '" aria-label="' + escapeHtml(GourdI18n.t('queue.send_steer')) + '"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg></button>'
                    : '';
                $item.html(
                    '<span class="queue-item-index">' + (index + 1) + '</span>' +
                    contentHtml + statusHtml + actionHtml +
                    (!isDispatching && !item.originSteerId ? '<button type="button" class="queue-item-remove" title="' + escapeHtml(GourdI18n.t('queue.remove')) + '" aria-label="' + escapeHtml(GourdI18n.t('queue.remove')) + '">&times;</button>' : '')
                );

                /* 图片占位改用 DOM 构建：路径直接拼进 HTML 字符串属性属于注入面
                   （含引号/尖括号的文件名会撕开标签结构）。位置与旧版一致：
                   排在 .queue-item-attachments 内文件计数之前。 */
                if (imagePaths.length > 0) {
                    var attachWrap = $item.find('.queue-item-attachments')[0];
                    if (attachWrap) {
                        var attachAnchor = $(attachWrap).children('.queue-attach-badge')[0] || null;
                        for (var ip = 0; ip < imagePaths.length; ip++) {
                            var thumbEl = document.createElement('span');
                            thumbEl.className = 'queue-attach-thumb';
                            thumbEl.setAttribute('data-attach-path', imagePaths[ip]);
                            if (attachAnchor) attachWrap.insertBefore(thumbEl, attachAnchor);
                            else attachWrap.appendChild(thumbEl);
                        }
                    }
                }

                if (canSteer) {
                    $item.find('.queue-item-steer').on('click', function(e) {
                        e.stopPropagation();
                        // 禁用当前按钮防止连点；服务端按持久化 UUID 核验真实身份。
                        $(this).prop('disabled', true);
                        sendQueuedSteer(sess, item);
                    });
                }
                if (!isDispatching && !item.originSteerId) {
                    $item.find('.queue-item-remove').on('click', function() {
                        if (index === 0) {
                            window.messageQueue.shift(sessionId).then(function() {
                                updateMessageQueueUI();
                            });
                        } else {
                            showToast(GourdI18n.t('queue.remove_wait'), 'warning');
                        }
                    });
                }
                $list.append($item);
            });
            upgradeQueueThumbs($list, sessionId);
        }
        var $count = $(countSelector);
        if ($count.length) $count.text(GourdI18n.t('queue.count', { n: queue.length }));
    }
}

/* 队列面板图片缩略图升级：整列一次 meta 请求（内部自带缓存 / 在途合并 / 分批），
   有 dataUrl 的占位替换为 22px 缩略图；失败的同组占位合并为一个「图 N」徽标。
   请求失败（fetchAttachmentMeta 内部已兜底为全 null）→ 全部降级徽标，面板不残加载位。 */
function upgradeQueueThumbs($list, sessionId) {
    var $thumbs = $list.find('.queue-attach-thumb[data-attach-path]');
    if (!$thumbs.length) return;
    var paths = [];
    $thumbs.each(function() { paths.push(this.getAttribute('data-attach-path')); });
    fetchAttachmentMeta(sessionId, paths).then(function(items) {
        var byPath = {};
        (items || []).forEach(function(it) { if (it && it.path) byPath[it.path] = it; });
        var failedGroups = [];
        $thumbs.each(function() {
            var el = this;
            var parent = el.parentNode;
            if (!parent) return;
            var meta = byPath[el.getAttribute('data-attach-path')];
            if (meta && meta.dataUrl) {
                var img = document.createElement('img');
                img.className = 'queue-attach-img';
                img.decoding = 'async';
                img.src = meta.dataUrl;
                img.alt = meta.name || '';
                img.title = meta.name || '';
                parent.replaceChild(img, el);
                // 队列里的 22px 缩略图也要可点开看大图；addImageLightbox 自带 data('lightbox')
                // 幂等守卫，同容器被多张图重复调用安全
                if (typeof addImageLightbox === 'function') addImageLightbox(parent);
            } else {
                var group = null;
                for (var g = 0; g < failedGroups.length; g++) {
                    if (failedGroups[g].parent === parent) { group = failedGroups[g]; break; }
                }
                if (!group) { group = { parent: parent, els: [] }; failedGroups.push(group); }
                group.els.push(el);
            }
        });
        for (var gi = 0; gi < failedGroups.length; gi++) {
            var els = failedGroups[gi].els;
            var badge = document.createElement('span');
            badge.className = 'queue-attach-badge';
            badge.textContent = GourdI18n.t('queue.images', { n: els.length });
            failedGroups[gi].parent.replaceChild(badge, els[0]);
            for (var e = 1; e < els.length; e++) {
                if (els[e].parentNode) els[e].parentNode.removeChild(els[e]);
            }
        }
    });
}

async function processMessageQueue(targetSessionId) {
    var sessionId = targetSessionId || activeSessionId || SESSION_ID || 'chat-default';

    if (!window.messageQueue || _queueProcessing[sessionId]) return;

    /* 锁必须早于第一个 await；size() 期间的第二次调用不能并发 shift。 */
    _queueProcessing[sessionId] = true;
    try {
        var total = await window.messageQueue.size(sessionId);
        if (total === 0) {
            updateMessageQueueUI();
            return;
        }
        await processNextQueuedMessage(sessionId);
    } finally {
        _queueProcessing[sessionId] = false;
        updateMessageQueueUI();
    }
}

async function processNextQueuedMessage(sessionId) {
    // 队列必须按目标会话发送，不能借用全局输入框/sendMessage；否则后台会话 A 完成后
    // 会把 A 的队列项提交到用户当前查看的会话 B。
    var guardSess = sessionMap[sessionId] || getOrCreateSession(sessionId);
    if (!guardSess || guardSess._pendingResend || guardSess.isStreaming) return;

    var item = await window.messageQueue.shift(sessionId);

    if (!item) {
        // 队列为空，结束
        return;
    }

    updateMessageQueueUI();

    var text = item.content || '';
    var imagePaths = item.imagePaths || [];
    var filePaths = item.filePaths || [];

    // 队列条目持久化的是【已落盘】的会话内相对路径（附件在入队那一刻就传到了 uploads/），
    // 这里合成按路径引用的附件条目，postChatInput 走 attachmentPaths 分支，
    // 后端从会话目录读回同一份文件——与立即发送共用同一套附件语义。
    var queuedFiles = [];
    for (var qi = 0; qi < imagePaths.length; qi++) {
        queuedFiles.push({ path: imagePaths[qi], attachmentsType: 'image' });
    }
    for (var qf = 0; qf < filePaths.length; qf++) {
        queuedFiles.push({ path: filePaths[qf], attachmentsType: 'file' });
    }

    // 纯附件条目 content 为空：气泡上补一个与正常发送同口径的占位文案，
    // 否则气泡是空的，用户看不出这条队列项到底发了什么。发给后端的仍是原始 text，
    // 空输入的兜底文案由后端统一生成，两条路径不各说一套。
    var displayText = text;
    if (!displayText && queuedFiles.length > 0) {
        displayText = imagePaths.length > 0
            ? GourdI18n.t('streaming.describe_images')
            : GourdI18n.t('streaming.process_files');
    }

    // 队列用户气泡也要乐观渲染；recovery 按 clientMessageId 跳过 user 回放的前提就是本地已展示。
    // 附件路径同时交给气泡：内部会经 meta 端点升级为真实缩略图，
    // 拉取失败自动降级为数量徽标（与 renderUserAttachmentMeta 同观感）。
    appendUserMessage(guardSess, displayText, null, null, null,
        { imagePaths: imagePaths, filePaths: filePaths });
    guardSess._pendingClientMessageId = 'msg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    // 与 sendMessage 同口径登记待回显集合：队列连发时单槽位会被下一条覆盖，
    // 前一条的回显认不出自己 → 重复渲染用户气泡（registerPendingEchoId 见 app-streaming.js）。
    if (typeof registerPendingEchoId === 'function') registerPendingEchoId(guardSess, guardSess._pendingClientMessageId);
    /* 无 id 回显帧的文本兜底与 sendMessage 同口径：记下本轮 wire 原文。
       【2026-11 双气泡修复】user 广播帧若因旧内核丢 clientMessageId（multipart
       解析曾无该分支）而不带身份，id 认亲失效后全靠「尾部同文」认亲——
       sendMessage 设了 _lastSentWireText 所以普通消息被兜住，而队列派发从未设置，
       队列消息的回显被他端化 → 同一条消息渲染两次。 */
    guardSess._lastSentWireText = text;
    guardSess._requestStartSeq = guardSess.lastEventSeq || 0;
    guardSess._awaitingSendAck = true;
    guardSess._sendAckConfirmed = false;
    guardSess._queueOriginItem = item;
    sendWithFormDataGrouped(guardSess, text, queuedFiles);

    // 等待目标会话发送完成（不能看全局 isStreaming，它属于当前活动会话）。
    await new Promise(function(resolve) {
        var checkInterval = setInterval(function() {
            var target = sessionMap[sessionId];
            if (!target || !target.isStreaming) {
                clearInterval(checkInterval);
                resolve();
            }
        }, 500);
    });

    // 本条被 busy 暂存：停止本轮出队，等 done 后的自动补发链路接管（补发完成会再触发队列处理）
    var afterSess = sessionMap[sessionId];
    if (afterSess && afterSess._pendingResend) return;

    // 继续处理下一条
    var remainingAfter = await window.messageQueue.size(sessionId);
    if (remainingAfter > 0) {
        await processNextQueuedMessage(sessionId);
    }
}

// 清空队列按钮
$(document).on('click', '#queue-clear-btn', function() {
    var sessionId = activeSessionId || SESSION_ID || 'chat-default';
    if (window.messageQueue && !_queueProcessing[sessionId]) {
        window.messageQueue.clear(sessionId).then(function() {
            updateMessageQueueUI();
        });
    }
});
$(document).on('click', '#welcome-queue-clear-btn', function() {
    var sessionId = activeSessionId || SESSION_ID || 'chat-default';
    if (window.messageQueue && !_queueProcessing[sessionId]) {
        window.messageQueue.clear(sessionId).then(function() {
            updateMessageQueueUI();
        });
    }
});

/* 点击队列 chip：显式切换展开状态；其他工具栏面板临时遮闭不改变这个偏好。 */
$(document).on('click', '#chatQueueChip', function(e) {
    e.stopPropagation();
    var $target = $('#message-queue-container');
    if (!$target.length) return;
    var sessionId = activeSessionId || SESSION_ID || 'chat-default';

    if ($target.is(':hidden') || $target.hasClass('collapsed')) {
        _queuePanelCollapsed[sessionId] = false;
        if (typeof window.closeAllToolbarPanels === 'function') window.closeAllToolbarPanels();
        $target.show().removeClass('collapsed');
    } else {
        _queuePanelCollapsed[sessionId] = true;
        $target.hide();
    }
});

window.updateMessageQueueUI = updateMessageQueueUI;
window.processMessageQueue = processMessageQueue;
