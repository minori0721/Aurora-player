import { SLOT_COUNT } from '../storage/loop-presets.js';

function time(seconds) {
    const ms = Math.round(seconds * 1000);
    return String(Math.floor(ms / 60000)).padStart(2, '0') + ':' + (ms % 60000 / 1000).toFixed(3).padStart(6, '0');
}

const label = item => time(item.start) + ' → ' + time(item.end);
const number = index => String(index + 1).padStart(2, '0');

export function createPresetView() {
    const byId = id => document.getElementById(id);
    const list = byId('preset-list'), save = byId('preset-save'), toggle = byId('preset-toggle');
    const dialog = byId('preset-dialog'), name = byId('preset-name'), target = byId('preset-target');
    const submit = byId('preset-submit'), title = byId('preset-title');
    let open = null, manage, pending;

    function message(text) {
        byId('preset-status').textContent = text;
        if (!byId('ana-result').hidden) byId('ana-save-status').textContent = text;
    }

    function finish(result) {
        if (!pending) return;
        const resolve = pending;
        pending = null;
        dialog.close();
        resolve(result);
    }

    function prompt(heading, point, action, initial = null) {
        title.textContent = heading;
        byId('preset-description').textContent = (point.name ? point.name + ' · ' : '') + label(point);
        name.hidden = initial === null;
        name.value = initial || '';
        target.hidden = true;
        submit.textContent = action;
        dialog.showModal();
        if (!name.hidden) name.select();
        else byId('preset-cancel').focus();
        return new Promise(resolve => { pending = resolve; });
    }

    async function edit(point, slots, index, overwrite) {
        const choose = index < 0;
        if (choose) index = 0;
        const initial = slots[index]?.name || '循环 ' + number(index);
        const result = prompt(choose ? '存档已满，选择覆盖位置' : overwrite ? '覆盖存档 ' + number(index) + '？' : '保存循环 ' + number(index),
            point, choose || overwrite ? '确认覆盖' : '保存', initial);
        if (choose) {
            target.replaceChildren(...slots.map((item, i) => element('option', number(i) + ' · ' + item.name)));
            target.hidden = false;
            target.onchange = () => { name.value = slots[target.selectedIndex].name; };
            target.focus();
        }
        if (!await result) return null;
        if (choose) index = target.selectedIndex;
        return { index, name: name.value.trim() || slots[index]?.name || initial };
    }

    function reset() {
        finish(false);
        message('');
        save.disabled = byId('ana-save').disabled = true;
        byId('preset-count').textContent = '';
        list.replaceChildren();
        open = null;
    }

    function bind(handler) {
        manage = handler;
        byId('preset-form').addEventListener('submit', event => { event.preventDefault(); finish(true); });
        byId('preset-cancel').addEventListener('click', () => finish(false));
        dialog.addEventListener('cancel', event => { event.preventDefault(); finish(false); });
        save.addEventListener('click', () => manage('save'));
        toggle.addEventListener('click', () => {
            list.hidden = !list.hidden;
            toggle.setAttribute('aria-expanded', String(!list.hidden));
        });
    }

    function element(tag, text, style) {
        const node = document.createElement(tag);
        node.className = style || '';
        node.textContent = text;
        return node;
    }

    function render(record, range, ready, conflict) {
        if (!record) return;
        const { recent, slots, selected } = record;
        save.disabled = !ready || !range;
        byId('ana-save').disabled = !ready;
        byId('preset-count').textContent = slots.filter(Boolean).length + '/' + SLOT_COUNT;
        const rows = [];
        const matches = item => item && range && item.start === range.start && item.end === range.end && !conflict(item);
        const active = slots.findIndex(matches);
        function add(item, index) {
            if (!item) return;
            const row = element('div', '', 'preset-row');
            const text = item.name || '最近使用';
            const load = element('button', '', 'preset-load');
            const more = element('button', '•••', 'preset-more');
            if (index === active && matches(item)) row.dataset.current = '';
            const isDefault = index >= 0 && selected === index;
            load.append(element('small', index < 0 ? '↶' : number(index)), element('strong', (isDefault ? '默认 · ' : '') + text),
                element('span', label(item), 'preset-time'));
            load.title = conflict(item) || '载入 ' + text;
            load.disabled = !ready;
            load.onclick = () => manage('load', index);
            more.title = text + ' · 更多操作';
            more.setAttribute('aria-label', more.title);
            more.setAttribute('aria-expanded', String(open === index));
            more.onclick = () => {
                open = open === index ? null : index;
                render(record, range, ready, conflict);
                list.querySelector('[aria-expanded="true"]')?.focus({ preventScroll: true });
                list.querySelector('.preset-menu')?.scrollIntoView({ block: 'nearest' });
            };
            row.append(load, more);
            rows.push(row);
            if (open !== index) return;
            const menu = element('div', '', 'preset-menu');
            const actions = [['preview', '试听接缝'], ['export', '导出 SLI']];
            if (index >= 0) actions.push(['default', isDefault ? '取消默认' : '设为默认'], ['rename', '重命名'], ['overwrite', '覆盖'], ['delete', '删除']);
            for (const [op, caption] of actions) {
                const button = element('button', caption);
                button.dataset.op = op;
                button.disabled = (op === 'preview' && !ready) || (op === 'overwrite' && save.disabled);
                if (op === 'default') button.setAttribute('aria-pressed', String(isDefault));
                button.onclick = () => {
                    open = null;
                    menu.remove();
                    more.setAttribute('aria-expanded', 'false');
                    more.focus({ preventScroll: true });
                    manage(op, index);
                };
                menu.append(button);
            }
            rows.push(menu);
        }
        add(recent, -1);
        slots.forEach(add);
        list.replaceChildren(...rows);
    }

    return { bind, reset, message, edit, render, confirm: prompt,
        async rename(item) { return await prompt('重命名存档', item, '保存', item.name) && name.value.trim(); } };
}
