// Alert settings dialog. Checking and notifying happen in the Python service, so closing the page is fine.
const isPrice = rule => rule.startsWith('price_')

export function createAlerts({$, api, open, esc, fmt, dt, modal, getContext}) {
    const TITLE = '買點提醒'
    let data = null, form = null, ticket = 0

    const showing = () => modal.open && $('dt').textContent === TITLE
    const say = (message, error = false) => { $('alMsg').textContent = message; $('alMsg').className = error ? 'miss' : 'mint' }

    // A failed request leaves the dialog and what was typed as they are.
    async function act(path, body, done) {
        try {
            const res = await api(path, body)
            if (!showing()) return
            if (res.alerts) { data = res; draw() }
            say(done)
        } catch (e) { if (showing()) say(e.message, true) }
    }

    function kronosText(k) {
        const t = k.track
        if (k.error) return '目前無法檢查：' + k.error
        if (t.signal_reliable) return '過去表現已達標。每根 5 分鐘 K 線收盤時檢查，偏多就通知。'
        if (t.verdict === 'insufficient') return '驗證中：已累積 ' + t.count + ' / ' + t.min_count + ' 段不重疊的 5 小時預測，達標前不會通知。'
        return '過去 ' + t.count + ' 段沒有證明比「價格不變」準（方向命中 ' + t.trend_hits + ' 段），因此不會通知。'
    }

    async function drawStats() {
        const mine = ++ticket, box = $('alStats')
        if (isPrice(form.rule)) { box.textContent = '到價時通知一次，之後自動停用。'; return }
        box.textContent = '正在計算這個條件過去的成績…'
        try {
            const res = await api('alert-stats?symbol=' + form.symbol + '&interval=' + form.interval)
            if (mine !== ticket || !showing()) return
            const s = res.stats[form.rule], pct = v => (v >= 0 ? '+' : '') + fmt(v, 2) + '%'
            const past = '近 ' + fmt(res.days, 0) + ' 天出現 ' + s.count + ' 次（重疊的只算一次）。'
            box.textContent = past + (s.count ? '之後 ' + s.hold + ' 根平均 ' + pct(s.mean_pct) + '，隨便進場平均 ' + pct(s.any_bar_pct) + '。' : '') +
                (s.verdict === 'better' ? '過去表現較好，但不保證未來。' : s.verdict === 'insufficient' ? '次數太少，無法判斷有沒有用。' : '沒有證明比隨便進場好。')
        } catch (e) { if (mine === ticket && showing()) box.textContent = e.message }
    }

    function draw() {
        const ctx = getContext(), sel = (list, value) => list.map(([id, name]) => '<option value="' + id + '"' + (id === value ? ' selected' : '') + '>' + esc(name) + '</option>').join('')
        const names = {...data.rules, price_below: '價格跌到', price_above: '價格漲到'}
        const row = (title, hint, buttons) => '<div class="alertrow"><span><strong>' + esc(title) + '</strong><small>' + esc(hint) + '</small></span>' + buttons + '</div>'
        const state = a => a.enabled ? '監看中' : isPrice(a.rule) && a.last_bar ? '已通知，已停用' : '已停用'
        open(TITLE,
            '<p>符合條件時跳出 Windows 通知。Kronos 服務視窗要保持開啟，網頁可以關掉。</p>' +
            '<h3>新增提醒</h3>' +
            '<div class="formrow"><label for="alSym">標的</label><select id="alSym">' + sel(ctx.symbols.map(s => [s.id, s.name]), form.symbol) + '</select></div>' +
            '<div class="formrow"><label for="alRule">條件</label><select id="alRule">' + sel(Object.entries(names), form.rule) + '</select></div>' +
            '<div class="formrow" id="alPriceRow"><label for="alPrice">價格</label><input type="number" id="alPrice" min="0" step="any" value="' + esc(form.price) + '"></div>' +
            '<div class="formrow" id="alTfRow"><label for="alTf">K 線週期</label><select id="alTf">' + sel(ctx.intervals.map(v => [v.id, v.label]), form.interval) + '</select></div>' +
            '<div class="previewbox" id="alStats"></div>' +
            '<div class="buttons"><button id="alTest" class="border">傳送測試通知</button><button id="alAdd" class="primary">新增提醒</button></div>' +
            '<p id="alMsg" role="status" aria-live="polite"></p>' +
            '<h3>我的提醒</h3>' +
            (data.alerts.map((a, i) => row(a.label, state(a),
                '<button class="border" data-al="' + i + '" data-do="' + (a.enabled ? 'disable' : 'enable') + '">' + (a.enabled ? '停用' : '啟用') + '</button>' +
                '<button class="border" data-al="' + i + '" data-do="delete">刪除</button>')).join('') || '<p>還沒有設定提醒。</p>') +
            '<h3>Kronos 模型訊號</h3>' +
            row('NAS100 5 分鐘偏多訊號', data.kronos.enabled ? kronosText(data.kronos) : '已停用',
                '<button class="border" id="alKronos">' + (data.kronos.enabled ? '停用' : '啟用') + '</button>') +
            (data.log.length ? '<h3>最近通知</h3>' + data.log.map(l => row(dt(l.time) + ' · ' + l.title, l.error ? '通知沒有送出：' + l.error : l.message, '')).join('') : '')
        )
        if (!data.watcher.running) say('監看目前沒有執行，請重新啟動 Kronos。', true)
        else if (data.watcher.errors.length) say('部分提醒暫時無法檢查：' + data.watcher.errors[0], true)

        function sync() {
            form = {symbol: $('alSym').value, rule: $('alRule').value, interval: $('alTf').value, price: $('alPrice').value}
            $('alPriceRow').hidden = !isPrice(form.rule); $('alTfRow').hidden = isPrice(form.rule)
        }
        for (const id of ['alSym', 'alRule', 'alTf']) $(id).onchange = () => { sync(); drawStats() }
        $('alPrice').oninput = sync
        $('alAdd').onclick = () => { sync(); act('alerts', form, '已新增提醒。') }
        $('alTest').onclick = () => { say('正在傳送…'); act('alerts-test', {}, '已送出，請看畫面右下角或通知中心。') }
        $('alKronos').onclick = () => act('alerts-kronos', {enabled: !data.kronos.enabled}, '已更新。')
        $('content').querySelectorAll('[data-al]').forEach(b => {
            b.onclick = () => act('alerts/' + data.alerts[b.dataset.al].id, {action: b.dataset.do}, '已更新。')
        })
        sync(); drawStats()
    }

    return async function show() {
        const ctx = getContext()
        open(TITLE, '<p>正在讀取提醒設定…</p>')
        try {
            const res = await api('alerts')
            if (!showing()) return
            data = res
            form = {symbol: ctx.symbolId, rule: 'price_below', interval: ctx.interval, price: ''}
            draw()
        } catch (e) { if (showing()) $('content').textContent = e.message }
    }
}
