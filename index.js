const SETTINGS_KEY = 'floorBookmarks';
const PALETTES = new Set(['theme', 'neutral', 'custom']);
const DEFAULT_ACCENT = '#64748b';
const MESSAGE_SELECTOR = '.mes[mesid]';
const EMPTY_CHAT = { kind: '', owner: '', chatId: '', name: '' };
const OMIT_FROM_SNAPSHOT = [
    'script', 'style', 'template', 'link', 'meta', 'base', 'noscript', 'object', 'embed',
    'think', 'thinking', 'reasoning', 'analysis', '.mes_reasoning_details', '.mes_reasoning',
    '[data-reasoning]', '.TH-collapse-code-block-button', '.code-copy', '.sr-only',
    '.visually-hidden', '[hidden]', '[inert]', '.TH-render > :not(iframe)',
].join(', ');
const FRAME_STYLE = [
    'display', 'box-sizing', 'color', 'background', 'font-family', 'font-size', 'font-style',
    'font-weight', 'line-height', 'letter-spacing', 'text-align', 'text-decoration',
    'text-transform', 'text-shadow', 'white-space', 'word-break', 'opacity',
    'margin', 'padding', 'border', 'border-radius', 'box-shadow', 'max-width',
    'min-height', 'object-fit', 'aspect-ratio', 'flex', 'flex-direction', 'flex-wrap', 'gap',
    'align-items', 'justify-content', 'grid-template-columns', 'vertical-align',
];
const SANITIZE_SNAPSHOT = {
    FORBID_TAGS: ['script', 'style', 'iframe', 'frame', 'object', 'embed', 'form', 'input', 'link', 'meta', 'base', 'template'],
    FORBID_ATTR: ['id', 'name', 'srcdoc', 'autofocus', 'form', 'target', 'ping'],
    ALLOW_DATA_ATTR: false,
};

let panel;
let results;
let search;
let colorInput;
let paletteSelect;
let status;
let openSections = new Set();
let showingSearch = false;
let refreshPending = false;
let jumping = false;
let toolbarObserver;
let menuObserver;
let observedChat;
let observedMenu;
let purifier;

const context = () => window.SillyTavern?.getContext?.();

function settings() {
    const store = context().extensionSettings;
    store[SETTINGS_KEY] ??= { bookmarks: [], palette: 'theme', accent: DEFAULT_ACCENT };
    return store[SETTINGS_KEY];
}

function persist() {
    context().saveSettingsDebounced();
}

function getChatLocation(ctx) {
    const chatId = String(ctx.chatId ?? ctx.getCurrentChatId?.() ?? '');
    if (!chatId) return EMPTY_CHAT;

    if (ctx.groupId != null && ctx.groupId !== '') {
        const group = ctx.groups?.find(item => String(item.id) === String(ctx.groupId));
        return { kind: 'group', owner: String(ctx.groupId), chatId, name: group?.name || '群聊' };
    }

    const character = ctx.characters?.[ctx.characterId];
    if (!character?.avatar) return EMPTY_CHAT;
    return { kind: 'character', owner: character.avatar, chatId, name: character.name || '角色' };
}

function sameChat(a, b) {
    return a.kind === b.kind && a.owner === b.owner && a.chatId === b.chatId;
}

function getCategory(ctx, location, message) {
    if (location.kind === 'group' && !message.is_user && !message.is_system) {
        const group = ctx.groups?.find(item => String(item.id) === location.owner);
        const namedMembers = ctx.characters.filter(item =>
            group?.members?.includes(item.avatar) && item.name === message.name);
        const avatar = message.original_avatar || (namedMembers.length === 1 ? namedMembers[0].avatar : '');
        const character = avatar && ctx.characters.find(item => item.avatar === avatar);
        if (character) return { kind: 'character', owner: avatar, name: character.name };
    }
    return { kind: location.kind, owner: location.owner, name: location.name };
}

function getCategoryName(ctx, category) {
    if (category.kind === 'character') {
        return ctx.characters?.find(item => item.avatar === category.owner)?.name || category.name;
    }
    return ctx.groups?.find(item => String(item.id) === category.owner)?.name || category.name;
}

function getStamp(message) {
    return String(message.send_date ?? '');
}

function getSpeaker(message) {
    if (message.is_system) return 'system';
    if (message.is_user) return 'user';
    return message.original_avatar || message.name || '';
}

function fingerprint(text) {
    let hash = 2166136261;
    for (let offset = 0; offset < text.length; offset++) {
        hash = Math.imul(hash ^ text.charCodeAt(offset), 16777619);
    }
    return `${text.length}:${(hash >>> 0).toString(16)}`;
}

function matchesVariant(bookmark, text) {
    return typeof text === 'string' && fingerprint(text) === bookmark.fingerprint;
}

function resolveFloor(bookmark, chat) {
    const sameSpeaker = item => item && getSpeaker(item) === bookmark.speaker;
    const sameStamp = item => getStamp(item) === bookmark.stamp ||
        item.swipe_info?.some(swipe => swipe && getStamp(swipe) === bookmark.stamp);
    const sameText = item => matchesVariant(bookmark, item.mes) ||
        item.swipes?.some(text => matchesVariant(bookmark, text));
    const original = chat[bookmark.index];
    if (sameSpeaker(original) && bookmark.stamp && sameStamp(original) && sameText(original)) {
        return bookmark.index;
    }

    let stampMatch = -1;
    let stampCount = 0;
    let textMatch = -1;
    let textCount = 0;
    for (let index = 0; index < chat.length; index++) {
        const message = chat[index];
        if (!sameSpeaker(message)) continue;
        if (bookmark.stamp && !sameStamp(message)) continue;
        stampMatch = index;
        stampCount++;
        if (sameText(message)) {
            textMatch = index;
            textCount++;
        }
    }

    if (textCount === 1) return textMatch;
    if (bookmark.stamp && stampCount === 1) return stampMatch;
    if (!bookmark.stamp && sameSpeaker(original) && sameText(original)) return bookmark.index;
    return -1;
}

function el(tag, className, value) {
    const item = document.createElement(tag);
    if (className) item.className = className;
    if (value !== undefined) item.textContent = value;
    return item;
}

function icon(name, style = 'solid') {
    const item = el('span', `fa-${style} fa-${name} fa-fw`);
    item.setAttribute('aria-hidden', 'true');
    return item;
}

function button(className, label, glyph) {
    const item = el('button', className, label);
    item.type = 'button';
    if (glyph) item.prepend(icon(glyph));
    return item;
}

function notify(message) {
    if (window.toastr?.info) window.toastr.info(message);
}

function toggleBookmark(event, messageNode) {
    event.preventDefault();
    event.stopPropagation();
    const ctx = context();
    const location = getChatLocation(ctx);
    const index = Number(messageNode.getAttribute('mesid'));
    const message = ctx.chat[index];
    if (!location.kind || typeof message?.mes !== 'string') return;

    const bookmarks = settings().bookmarks;
    const saved = bookmarks.findIndex(item =>
        sameChat(item.location, location) && resolveFloor(item, ctx.chat) === index);
    if (saved >= 0) {
        bookmarks.splice(saved, 1);
        notify('已取消收藏');
    } else {
        bookmarks.push({
            location,
            category: getCategory(ctx, location, message),
            index,
            stamp: getStamp(message),
            speaker: getSpeaker(message),
            name: message.name || location.name,
            fingerprint: fingerprint(message.mes),
            content: captureBody(messageNode),
            savedAt: Date.now(),
        });
        notify('已收藏这层');
    }
    persist();
    refreshToolbar();
}

function refreshToolbar() {
    const ctx = context();
    if (!ctx?.extensionSettings || !observedChat) return;
    const location = getChatLocation(ctx);
    const saved = new Map();
    let settingsChanged = false;
    let contentChanged = false;
    for (const bookmark of settings().bookmarks) {
        if (typeof bookmark.text === 'string') {
            bookmark.fingerprint = fingerprint(bookmark.text);
            delete bookmark.text;
            settingsChanged = true;
        }
        if (sameChat(bookmark.location, location)) {
            const index = resolveFloor(bookmark, ctx.chat);
            if (index >= 0) saved.set(index, bookmark);
        }
    }
    for (const row of observedChat.querySelectorAll(MESSAGE_SELECTOR)) {
        const toolbar = row.querySelector('.mes_buttons');
        if (!toolbar) continue;
        const index = Number(row.getAttribute('mesid'));
        let toggle = toolbar.querySelector('.fb-toggle');
        if (!toggle) {
            toggle = button('mes_button fb-toggle', '', 'bookmark');
            toggle.addEventListener('click', event => toggleBookmark(event, row));
            const edit = toolbar.querySelector(':scope > .mes_edit');
            if (edit) edit.before(toggle);
            else toolbar.append(toggle);
        }

        const bookmark = saved.get(index);
        if (bookmark && !bookmark.content && matchesVariant(bookmark, ctx.chat[index]?.mes)) {
            const content = captureBody(row);
            if (content) {
                bookmark.content = content;
                settingsChanged = true;
                contentChanged = true;
            }
        }
        const pressed = Boolean(bookmark);
        toggle.hidden = !location.kind || typeof ctx.chat[index]?.mes !== 'string';
        toggle.classList.toggle('is-saved', pressed);
        toggle.setAttribute('aria-pressed', String(pressed));
        toggle.setAttribute('aria-label', pressed ? '取消收藏这一层' : '收藏这一层');
        toggle.title = toggle.getAttribute('aria-label');
        toggle.firstElementChild.classList.toggle('fa-solid', pressed);
        toggle.firstElementChild.classList.toggle('fa-regular', !pressed);
    }
    if (settingsChanged) persist();
    if (contentChanged && panel?.open) renderList();
}

function addWandEntry() {
    if (!observedMenu || observedMenu.querySelector('#fb-wand-entry')) return;
    const entry = button('list-group-item flex-container flexGap5 interactable', '楼层收藏', 'bookmark');
    entry.id = 'fb-wand-entry';
    entry.addEventListener('click', openPanel);
    observedMenu.append(entry);
}

function scheduleRefresh() {
    if (refreshPending) return;
    refreshPending = true;
    requestAnimationFrame(() => {
        refreshPending = false;
        refreshToolbar();
    });
}

function watchHost() {
    const chat = document.getElementById('chat');
    const menu = document.getElementById('extensionsMenu');
    if (chat !== observedChat) {
        toolbarObserver.disconnect();
        observedChat?.removeEventListener('load', scheduleRefresh, true);
        if (chat) {
            toolbarObserver.observe(chat, { childList: true, subtree: true, attributes: true, attributeFilter: ['mesid'] });
            chat.addEventListener('load', scheduleRefresh, true);
        }
        observedChat = chat;
        scheduleRefresh();
    }
    if (menu !== observedMenu) {
        menuObserver.disconnect();
        if (menu) menuObserver.observe(menu, { childList: true });
        observedMenu = menu;
        addWandEntry();
    }
}

function snapshotSanitizer() {
    if (!purifier && typeof window.DOMPurify === 'function') purifier = window.DOMPurify(window);
    return purifier;
}

function copyVisible(source, target, state, inFrame = false) {
    if (source.nodeType === Node.TEXT_NODE) {
        target.append(source.data);
        return;
    }
    if (source.nodeType !== Node.ELEMENT_NODE || source.matches(OMIT_FROM_SNAPSHOT)) return;
    const style = source.ownerDocument.defaultView.getComputedStyle(source);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
        style.contentVisibility === 'hidden' || style.opacity === '0') return;

    if (source.localName === 'iframe') {
        const frameDocument = source.contentDocument;
        if (!frameDocument) {
            state.limited = true;
        } else if (frameDocument.readyState !== 'complete' || !frameDocument.body?.hasChildNodes()) {
            if (source.hasAttribute('srcdoc') || source.getAttribute('src')) state.pending = true;
        } else {
            copyVisible(frameDocument.body, target, state, true);
        }
        return;
    }

    const summary = source.localName === 'details'
        ? source.querySelector(':scope > summary') : null;
    if (summary && /^(?:查看)?(?:模型)?(?:思考链|思考过程|思考|推理过程|推理|chain of thought|reasoning|thinking)\s*[:：]?$/iu.test(summary.textContent.trim())) return;

    const doc = target.ownerDocument;
    const copy = source.localName === 'body' ? doc.createElement('div') : doc.importNode(source, false);
    if (inFrame && copy.style) {
        for (const property of FRAME_STYLE) {
            const value = style.getPropertyValue(property);
            if (value) copy.style.setProperty(property, value);
        }
    }
    if (source.localName === 'img' && source.currentSrc) {
        copy.setAttribute('src', source.currentSrc);
        copy.removeAttribute('srcset');
    }
    target.append(copy);
    if (source.localName === 'details' && !source.open) {
        if (summary) copyVisible(summary, copy, state, inFrame);
        return;
    }
    for (const child of source.childNodes) copyVisible(child, copy, state, inFrame);
}

function visibleText(node) {
    if (node.nodeType === Node.TEXT_NODE) return node.data;
    if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return '';
    const text = Array.from(node.childNodes, visibleText).join('');
    return /^(?:address|article|blockquote|br|div|h[1-6]|hr|li|p|pre|section|summary|td|tr)$/i.test(node.localName)
        ? `\n${text}\n` : text;
}

function captureBody(row) {
    const body = row.querySelector('.mes_text');
    const sanitizer = snapshotSanitizer();
    if (!body || !sanitizer?.isSupported) return undefined;

    const doc = document.implementation.createHTMLDocument('');
    const root = doc.createElement('div');
    const state = { limited: false, pending: false };
    copyVisible(body, root, state);
    if (state.pending) return undefined;

    const fragment = sanitizer.sanitize(root.firstElementChild?.innerHTML ?? '', {
        ...SANITIZE_SNAPSHOT,
        RETURN_DOM_FRAGMENT: true,
    });
    const text = visibleText(fragment).trim();
    const cleaned = doc.createElement('div');
    cleaned.append(fragment);
    return { html: cleaned.innerHTML, text, limited: state.limited };
}

function applyPalette() {
    const { palette, accent } = settings();
    const effective = PALETTES.has(palette) ? palette : 'theme';
    panel.dataset.palette = effective;
    paletteSelect.value = effective;
    colorInput.value = /^#[0-9a-f]{6}$/i.test(accent) ? accent : DEFAULT_ACCENT;
    panel.style.setProperty('--fb-custom-accent', colorInput.value);
    colorInput.hidden = effective !== 'custom';
}

function makePanel() {
    panel = el('dialog', 'fb-panel');
    panel.setAttribute('aria-labelledby', 'fb-title');

    const header = el('header', 'fb-heading');
    const title = el('h2', 'fb-title', '楼层收藏');
    title.id = 'fb-title';
    const close = button('fb-button fb-button-icon', '', 'xmark');
    close.title = '关闭';
    close.setAttribute('aria-label', close.title);
    close.addEventListener('click', () => panel.close());

    const toolbar = el('div', 'fb-toolbar');
    search = el('input', 'fb-search');
    search.type = 'search';
    search.placeholder = '搜索角色、聊天档、楼层名或正文';
    search.setAttribute('aria-label', search.placeholder);
    search.addEventListener('input', renderList);

    const controls = el('div', 'fb-controls');
    const label = el('label', 'fb-setting', '配色');
    paletteSelect = el('select', 'fb-mode');
    for (const [value, name] of [['theme', '跟随酒馆'], ['neutral', '灰白'], ['custom', '自定义']]) {
        const option = el('option', '', name);
        option.value = value;
        paletteSelect.append(option);
    }
    paletteSelect.addEventListener('change', () => {
        settings().palette = paletteSelect.value;
        applyPalette();
        persist();
    });
    label.append(paletteSelect);

    colorInput = el('input', 'fb-color');
    colorInput.type = 'color';
    colorInput.title = '自定义强调色';
    colorInput.setAttribute('aria-label', colorInput.title);
    colorInput.addEventListener('input', () => {
        settings().accent = colorInput.value;
        panel.style.setProperty('--fb-custom-accent', colorInput.value);
    });
    colorInput.addEventListener('change', persist);
    controls.append(label, colorInput);
    header.append(title, controls, close);
    toolbar.append(search);

    results = el('div', 'fb-results');
    status = el('p', 'fb-status');
    status.setAttribute('role', 'status');
    panel.append(header, toolbar, results, status);
    panel.addEventListener('click', event => {
        if (event.target === panel) {
            const rect = panel.getBoundingClientRect();
            if (event.clientX < rect.left || event.clientX > rect.right ||
                event.clientY < rect.top || event.clientY > rect.bottom) panel.close();
        }
    });
    document.body.append(panel);
}

function openPanel() {
    if (!panel) makePanel();
    status.textContent = '';
    search.value = '';
    results.replaceChildren();
    openSections.clear();
    showingSearch = false;
    applyPalette();
    renderList();
    if (!panel.open) panel.showModal();
    results.scrollTop = 0;
    // Open with focus on Close so mobile keyboards don't hide the collection.
    panel.querySelector('.fb-button-icon').focus();
}

function matchesSearch(bookmark, roleName, query) {
    const values = [roleName, bookmark.name, bookmark.location.name, bookmark.location.chatId,
        bookmark.customTitle, bookmark.content?.text];
    return !query || values.some(value => value?.toLocaleLowerCase().includes(query));
}

function renderList() {
    const ctx = context();
    const query = search.value.trim().toLocaleLowerCase();
    if (!showingSearch) {
        const open = results.querySelectorAll(
            ':scope > .fb-group[open], :scope > .fb-group > .fb-group-items > .fb-chat[open]',
        );
        openSections = new Set(Array.from(open, section => section.dataset.section));
    }
    showingSearch = Boolean(query);

    const groups = new Map();
    const bookmarks = [...settings().bookmarks].sort((a, b) => b.savedAt - a.savedAt);

    for (const bookmark of bookmarks) {
        const { kind, owner, chatId, name: chatOwnerName } = bookmark.location;
        const name = getCategoryName(ctx, bookmark.category);
        const text = bookmark.content?.text ?? '';
        if (!matchesSearch(bookmark, name, query)) continue;

        const roleKey = JSON.stringify([bookmark.category.kind, bookmark.category.owner]);
        if (!groups.has(roleKey)) groups.set(roleKey, { name, chats: new Map(), count: 0 });
        const role = groups.get(roleKey);
        const chatKey = JSON.stringify([roleKey, kind, owner, chatId]);
        if (!role.chats.has(chatKey)) {
            const label = kind === 'group' && bookmark.category.kind === 'character'
                ? `${chatOwnerName} · ${chatId}` : chatId;
            role.chats.set(chatKey, { label, items: [] });
        }
        role.chats.get(chatKey).items.push({ bookmark, text });
        role.count++;
    }

    const fragment = document.createDocumentFragment();
    for (const [roleKey, { name, chats, count }] of groups) {
        const role = makeSection('fb-group', roleKey, name, count);
        for (const [chatKey, { label, items }] of chats) {
            const chat = makeSection('fb-chat', chatKey, label, items.length);
            const updateChatLabel = () => {
                const titles = items.map(({ bookmark }) => bookmark.customTitle).filter(Boolean);
                chat.label.textContent = label;
                if (titles.length) {
                    chat.label.replaceChildren(el('span', 'fb-chat-titles', titles.join('、')),
                        el('span', 'fb-chat-file', label));
                    chat.label.title = label;
                } else {
                    chat.label.removeAttribute('title');
                }
            };
            updateChatLabel();
            for (const { bookmark, text } of items) {
                chat.items.append(renderCard(bookmark, text, () => {
                    if (matchesSearch(bookmark, name, query)) {
                        updateChatLabel();
                    } else {
                        renderList();
                        search.focus();
                    }
                }));
            }
            role.items.append(chat.section);
        }
        fragment.append(role.section);
    }
    if (!groups.size) {
        const message = query ? '没有找到匹配的收藏。' : '还没有收藏。点击聊天楼层铅笔旁的书签试试。';
        fragment.append(el('p', 'fb-empty', message));
    }
    results.replaceChildren(fragment);
}

function makeSection(className, key, label, count) {
    const section = el('details', className);
    section.dataset.section = key;
    section.open = showingSearch || openSections.has(key);
    const summary = el('summary', `${className}-summary`);
    const labelNode = el('span', '', label);
    summary.append(labelNode, el('span', `${className}-count`, String(count)));
    const items = el('div', `${className}-items`);
    section.append(summary, items);
    return { section, items, label: labelNode };
}

function editFloorTitle(header, pencil, bookmark, onSave) {
    const existing = header.nextElementSibling;
    if (existing?.matches('.fb-name-editor')) {
        existing.querySelector('input').focus();
        return;
    }
    const form = el('form', 'fb-name-editor');
    const input = el('input', 'fb-name-input');
    input.type = 'text';
    input.enterKeyHint = 'done';
    input.placeholder = '楼层名字（留空恢复默认）';
    input.setAttribute('aria-label', input.placeholder);
    input.value = bookmark.customTitle || '';
    const save = button('fb-button', '保存');
    save.type = 'submit';
    const cancel = button('fb-button', '取消');
    const close = () => {
        form.remove();
        pencil.focus({ preventScroll: true });
    };
    cancel.addEventListener('click', close);
    form.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !event.isComposing) {
            event.preventDefault();
            event.stopPropagation();
            close();
        }
    });
    form.addEventListener('submit', event => {
        event.preventDefault();
        const title = input.value.trim();
        close();
        if (title === (bookmark.customTitle || '')) return;
        if (title) bookmark.customTitle = title;
        else delete bookmark.customTitle;
        persist();
        onSave();
    });
    form.append(input, save, cancel);
    header.after(form);
    input.focus();
    input.select();
}

function renderCard(bookmark, text, onRename) {
    const card = el('article', 'fb-card');
    const header = el('div', 'fb-card-header');
    const name = el('div', 'fb-card-name');
    const title = el('span', '', bookmark.customTitle || bookmark.name);
    const floor = el('span', 'fb-floor-ref', `#${bookmark.index}`);
    const pencil = button('fb-button fb-button-icon fb-rename', '', 'pencil');
    pencil.title = '修改楼层名字';
    pencil.setAttribute('aria-label', `修改 #${bookmark.index} 楼层名字`);
    pencil.addEventListener('click', () => editFloorTitle(header, pencil, bookmark, () => {
        title.textContent = bookmark.customTitle || bookmark.name;
        onRename();
    }));
    floor.append(pencil);
    name.append(title, ' · ', floor);

    const preview = el('details', 'fb-preview');
    const summary = el('summary', 'fb-card-body');
    const copy = text || '展开正文';
    const excerpt = copy.length > 200 ? `${copy.slice(0, 200)}…` : copy;
    summary.append(el('span', 'fb-excerpt', excerpt), el('span', 'fb-collapse-preview', '收起全文'));
    if (bookmark.content?.html) {
        preview.append(summary);
        preview.addEventListener('toggle', () => {
            if (!preview.open || preview.querySelector('.fb-rendered-host')) return;
            const wrapper = el('div', 'fb-rendered-host');
            const body = el('div', 'fb-rendered mes_text');
            const sanitizer = snapshotSanitizer();
            if (sanitizer?.isSupported) {
                body.append(sanitizer.sanitize(bookmark.content.html, {
                    ...SANITIZE_SNAPSHOT,
                    RETURN_DOM_FRAGMENT: true,
                }));
            }
            wrapper.append(body);
            preview.append(wrapper);
        });
    } else {
        const hint = bookmark.content ? '原楼没有可显示的正文。' : '等原楼显示后自动补存正文。';
        preview.append(el('p', 'fb-preview-note', hint));
    }
    if (bookmark.content?.limited) preview.append(el('p', 'fb-preview-note', '部分嵌入内容可在原楼查看。'));

    const actions = el('div', 'fb-card-actions');
    const jump = button('fb-button fb-button-primary', '跳到原楼');
    jump.addEventListener('click', () => jumpToBookmark(bookmark, jump));
    const remove = button('fb-button fb-button-icon', '', 'trash-can');
    remove.title = '移除收藏';
    remove.setAttribute('aria-label', remove.title);
    remove.addEventListener('click', () => {
        const bookmarks = settings().bookmarks;
        const index = bookmarks.indexOf(bookmark);
        if (index < 0) return;
        bookmarks.splice(index, 1);
        persist();
        scheduleRefresh();
        renderList();
        status.textContent = '已移除收藏';
    });
    actions.append(jump, remove);
    header.append(name, actions);
    card.append(header, preview);
    return card;
}

async function showBookmarkChat(location) {
    let ctx = context();
    if (sameChat(location, getChatLocation(ctx))) return;
    if (document.body.dataset.generating === 'true') throw new Error('请等回复生成完毕再切换聊天');

    if (location.kind === 'group') {
        const group = ctx.groups?.find(item => String(item.id) === location.owner);
        if (!group?.chats?.includes(location.chatId)) throw new Error('原群聊已找不到');
        if (String(ctx.groupId) !== location.owner) {
            const { openGroupById } = await import('/scripts/group-chats.js');
            if (String(context().groupId) !== location.owner) await openGroupById(group.id);
            ctx = context();
            if (String(ctx.groupId) !== location.owner) throw new Error('当前无法切换到原群聊');
        }
        if (!sameChat(location, getChatLocation(ctx))) await ctx.openGroupChat(group.id, location.chatId);
        return;
    }

    if (!ctx.characters.some(item => item.avatar === location.owner)) throw new Error('原角色已找不到');
    const response = await fetch('/api/characters/chats', {
        method: 'POST',
        headers: ctx.getRequestHeaders(),
        body: JSON.stringify({ avatar_url: location.owner, simple: true }),
    });
    if (!response.ok) throw new Error('暂时无法读取聊天列表');
    const chats = Object.values(await response.json() || {});
    if (!chats.some(item => item?.file_name === `${location.chatId}.jsonl`)) {
        throw new Error('原聊天已找不到');
    }
    ctx = context();
    if (document.body.dataset.generating === 'true') throw new Error('请等回复生成完毕再切换聊天');
    if (ctx.characters[ctx.characterId]?.avatar !== location.owner) {
        const id = ctx.characters.findIndex(item => item.avatar === location.owner);
        if (id < 0) throw new Error('原角色已找不到');
        await ctx.selectCharacterById(id, { switchMenu: false });
        ctx = context();
        if (ctx.characters[ctx.characterId]?.avatar !== location.owner) throw new Error('当前无法切换到原角色');
    }
    if (!sameChat(location, getChatLocation(ctx))) await ctx.openCharacterChat(location.chatId);
}

async function jumpToBookmark(bookmark, control) {
    if (jumping) return;
    jumping = true;
    control.disabled = true;
    status.textContent = '正在查找原楼…';
    try {
        await showBookmarkChat(bookmark.location);
        const ctx = context();
        if (!sameChat(bookmark.location, getChatLocation(ctx))) throw new Error('当前无法打开原聊天');
        const index = resolveFloor(bookmark, ctx.chat);
        if (index < 0) {
            throw new Error(bookmark.content ? '找不到原楼，仍可查看收藏时的正文' : '找不到原楼，暂时无法补存正文');
        }
        await ctx.executeSlashCommandsWithOptions(`/chat-jump ${index}`);
        status.textContent = '';
        panel.close();
    } catch (error) {
        status.textContent = error.message || '暂时无法打开原楼';
    } finally {
        jumping = false;
        control.disabled = false;
    }
}

function onChatRenamed({ avatarId, groupId, oldFileName, newFileName } = {}) {
    if (!oldFileName || !newFileName) return;
    const kind = groupId != null && groupId !== '' ? 'group' : 'character';
    const owner = String(kind === 'group' ? groupId : avatarId);
    const oldId = oldFileName.replace(/\.jsonl$/i, '');
    const newId = newFileName.replace(/\.jsonl$/i, '');
    const matching = settings().bookmarks.filter(item => sameChat(item.location, { kind, owner, chatId: oldId }));
    for (const bookmark of matching) bookmark.location.chatId = newId;
    if (matching.length) {
        persist();
        scheduleRefresh();
    }
}

function initialize() {
    const ctx = context();
    if (!ctx?.extensionSettings) return;
    toolbarObserver = new MutationObserver(scheduleRefresh);
    menuObserver = new MutationObserver(addWandEntry);
    // The host creates its wand menu during extension initialization.
    new MutationObserver(watchHost).observe(document.body, { childList: true, subtree: true });
    watchHost();
    const { eventSource, eventTypes } = ctx;
    for (const name of ['APP_READY', 'CHAT_CHANGED', 'MORE_MESSAGES_LOADED', 'MESSAGE_SWIPED',
        'CHARACTER_MESSAGE_RENDERED', 'USER_MESSAGE_RENDERED', 'MESSAGE_DELETED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED']) {
        if (eventTypes?.[name]) eventSource?.on(eventTypes[name], scheduleRefresh);
    }
    if (eventTypes?.CHAT_RENAMED) eventSource?.on(eventTypes.CHAT_RENAMED, onChatRenamed);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initialize, { once: true });
else initialize();
