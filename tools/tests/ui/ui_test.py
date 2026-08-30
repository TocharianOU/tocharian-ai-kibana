#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# Browser checks on a temporary test stack (headless Chromium, Playwright), with the scripted mock
# model. Screenshots of every step go to $OUT_DIR. Covers what only a real page shows:
#   - charts in answers render (temporary Lens chart; a dashboard panel through Kibana's dashboard,
#     alone; the data-aware window note)
#   - clicking a bar / slice and brushing a time range only add a selection chip above the input:
#     no action menu, no filter and no time change on the page the user is on
#   - the next question carries the selections to the model; a chip can be removed
#   - on a dashboard the model gets the numbers the charts show; a panel's menu offers to ask about it
#   - "Open dashboard" carries the window the card shows
#   - the Tocharian AI tab of a Discover document renders
# usage (in tools/tests/ui/Dockerfile's image, network host): STACK_ENV=<stack.env> OUT_DIR=<dir> ui_test.py
import json, os, re, sys, time, urllib.parse
from playwright.sync_api import sync_playwright, TimeoutError as PwTimeout

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from lib import Checks, target  # noqa: E402

T = target(sys.argv)
check = Checks()
OUT = os.environ.get('OUT_DIR', '/tmp/tt-ui')
os.makedirs(OUT, exist_ok=True)
SEED = json.load(open(os.path.join(os.environ['STACK_DIR'], 'seed.json')))
shot_n = [0]

CARD = '[data-test-subj="tocharianAiVisual"]'
CHIPS = '[data-test-subj="tocharianAiSelections"]'
# Kibana's action menu after a click on a chart (apply filter / zoom …); not the panel's hover toolbar
MENU = '[data-test-subj="multipleActionsContextMenu"], .euiPopover__panel .euiContextMenuPanel'


def shot(page, name):
    shot_n[0] += 1
    page.screenshot(path=os.path.join(OUT, f'{shot_n[0]:02d}-{name}.png'), full_page=False)


def login(page):
    page.goto(f'{T.kb}/login', wait_until='domcontentloaded')
    page.fill('[data-test-subj="loginUsername"]', T.admin[0])
    page.fill('[data-test-subj="loginPassword"]', T.admin[1])
    # the first login makes Elasticsearch create the user profile index; on a busy machine that can
    # pass Kibana's 30 s request timeout and Kibana asks to try again
    for attempt in range(1, 4):
        page.click('[data-test-subj="loginSubmit"]')
        try:
            page.wait_for_url(lambda u: '/login' not in u, timeout=60_000)
            return
        except PwTimeout:
            failed = page.get_by_text("We couldn't log you in").is_visible()
            if attempt == 3 or not failed:
                raise
            print(f'NOTE login attempt {attempt} failed (Kibana asked to try again), retrying', flush=True)


def wait_until(page, test, timeout):
    """page.wait_for_function repeats its test with eval() inside the page, which Kibana's content
    security policy refuses from 8.18 on; this repeats it from here and leaves the policy on"""
    end = time.monotonic() + timeout / 1000
    while not test():
        if time.monotonic() > end:
            raise PwTimeout(f'condition not met in {timeout} ms')
        page.wait_for_timeout(250)


def blank_icons(page):
    """plugin icons that drew nothing: EUI shows an empty icon for a name this Kibana does not have"""
    page.wait_for_timeout(1000)  # icons load one by one
    return page.evaluate("""() => [...document.querySelectorAll('[class*="tocharianAi"] svg.euiIcon')]
        .filter((i) => i.getAttribute('data-icon-type') !== 'empty' && !i.childElementCount && i.getBoundingClientRect().width > 0)
        .map((i) => i.getAttribute('data-icon-type') || i.parentElement.textContent.slice(0, 40))""")


def outside_view(page):
    """'' when the app fits the visible area: the composer and the navigation are visible without
    scrolling; otherwise what does not fit. The sizes are measured, so it does not matter that
    Playwright scrolls to what it clicks."""
    return page.evaluate("""() => {
        const app = document.querySelector('.tocharianAi__app');
        let s = app.parentElement;
        while (s && s !== document.body && !/^(auto|scroll)$/.test(getComputedStyle(s).overflowY)) s = s.parentElement;
        const inner = s && s !== document.body;
        const bottom = inner ? s.getBoundingClientRect().top + s.clientHeight : window.innerHeight;
        const over = Math.round(app.getBoundingClientRect().bottom + (inner ? s.scrollTop : window.scrollY) - bottom);
        const gap = -over;
        return over > 1 ? `the app ends ${over} px below the visible area` : gap > 40 ? `the app leaves ${gap} px empty` : '';
    }""")


def answers(scope):
    return scope.locator('[data-test-subj="tocharianAiAnswer"]')


def ask(page, scope, q, timeout=90_000):
    """types a question in the chat inside `scope` and waits for the new answer"""
    n = answers(scope).count()
    box = scope.locator('[data-test-subj="tocharianAiInput"]')
    send = scope.locator('[data-test-subj="tocharianAiSend"]')
    # the chat may still be loading (settings, conversation) and reset the input: retry until it holds
    for _ in range(10):
        box.click()
        box.fill(q)
        page.wait_for_timeout(400)
        if box.input_value() == q and send.is_enabled():
            break
    else:
        raise AssertionError(f'could not type the question (input "{box.input_value()[:40]}")')
    send.click()
    answers(scope).nth(n).wait_for(timeout=timeout)
    # the answer is complete when the run ends (no live steps, input usable again)
    wait_until(page, lambda: page.evaluate('() => !document.querySelector(".tocharianAi__a .euiLoadingSpinner")'), timeout)
    page.wait_for_timeout(500)
    return answers(scope).nth(n)


def wait_chart(card, timeout=60_000):
    """a rendered chart (Elastic Charts canvas) inside the card"""
    try:
        c = card.locator('.echChart canvas, canvas.echCanvasRenderer').first
        c.wait_for(timeout=timeout)
        # drawn at a usable size (a chart collapsed to a few pixels counts as not rendered)
        wait_until(card.page, lambda: c.evaluate('(el) => el.getBoundingClientRect().height > 80 && el.getBoundingClientRect().width > 150'), timeout)
        card.page.wait_for_timeout(1500)  # let the render settle (animations, legend)
        return True
    except PwTimeout:
        return False


def card_error(card):
    t = card.inner_text()
    return next((e for e in ('cannot be drawn', 'Something went wrong', 'Could not', 'Error', 'no longer on the dashboard') if e in t), None)


def chips(scope):
    c = scope.locator(f'{CHIPS} .euiBadge')
    return [c.nth(i).inner_text() for i in range(c.count())]


def plot_box(card):
    return card.locator('.echChart canvas').first.bounding_box()


def click_until_chip(page, scope, card, ys=(0.78, 0.6, 0.45), xs=(0.5, 0.35, 0.65, 0.2, 0.8)):
    """clicks points of the chart until a selection chip appears; returns (chip texts, menu seen)"""
    before = len(chips(scope))
    menu = False
    b = plot_box(card)
    for y in ys:
        for x in xs:
            page.mouse.click(b['x'] + b['width'] * x, b['y'] + b['height'] * y)
            page.wait_for_timeout(700)
            if page.locator(MENU).count():
                menu = True
                page.mouse.click(5, 300)  # close it (Escape would also close the flyout)
            if len(chips(scope)) > before:
                return chips(scope), menu
    return chips(scope), menu


def brush(page, card, x0=0.3, x1=0.6, y=0.5):
    b = plot_box(card)
    page.mouse.move(b['x'] + b['width'] * x0, b['y'] + b['height'] * y)
    page.mouse.down()
    for i in range(1, 11):
        page.mouse.move(b['x'] + b['width'] * (x0 + (x1 - x0) * i / 10), b['y'] + b['height'] * y)
        page.wait_for_timeout(30)
    page.mouse.up()
    page.wait_for_timeout(1200)


def time_line(card):
    return card.locator('.euiText').nth(1).inner_text()


with sync_playwright() as pw:
    browser = pw.chromium.launch(args=['--no-sandbox'])
    ctx = browser.new_context(viewport={'width': 1680, 'height': 1050}, timezone_id='UTC', locale='en-US')
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    try:
        login(page)
        check('login', True)

        # ---------------------------------------------------------- full page chat: chart of evidence
        page.goto(f'{T.kb}/app/tocharianAi', wait_until='networkidle')
        page.locator('[data-test-subj="tocharianAiInput"]').wait_for(timeout=60_000)
        a = ask(page, page, '[tt:evidence_chart] requests per host as a chart')
        card = a.locator(CARD).first
        ok = card.count() > 0 and wait_chart(card)
        shot(page, 'evidence-chart')
        check('evidence chart: card rendered with a chart', ok, card.inner_text()[:200] if card.count() else 'no card')
        if ok:
            check('evidence chart: no error in the card', card_error(card) is None, card_error(card))
            check('evidence chart: card says which evidence it charts', 'chart of evidence E1' in card.inner_text(), card.inner_text()[:300])
            check('evidence chart: hint to click or brush', 'add it to your next question' in card.inner_text())
            got, menu = click_until_chip(page, page, card)
            shot(page, 'evidence-chart-clicked')
            check('click on a bar: selection chip above the input', any('host.name = web-' in c for c in got), got)
            check('click on a bar: no action menu', not menu)
            a2 = ask(page, page, '[tt:selections] why is this host different?')
            t = a2.inner_text()
            shot(page, 'selections-answer')
            check('next question: the model saw the clicked value', 'TT-SEEN' in t and 'host.name = ' in t, t[:300])
            check('chips stay after sending (until removed)', len(chips(page)) == len(got), chips(page))
            page.locator(f'{CHIPS} [aria-label="Remove this selection"]').first.click()
            page.wait_for_timeout(500)
            check('chip removed with its cross', len(chips(page)) == len(got) - 1, chips(page))

        # ---------------------------------------------------------- working mode tag
        tag = page.locator('[data-test-subj="tocharianAiModePicker"]')
        check('mode tag: shows the page mode, automatic', tag.count() == 1 and 'Data analysis' in tag.inner_text() and 'auto' in tag.inner_text(), tag.inner_text() if tag.count() else 'no tag')
        tag.click()
        page.locator('[data-test-subj="tocharianAiMode-security"]').click()
        page.wait_for_timeout(300)
        check('mode tag: the pick shows', 'Security investigation' in tag.inner_text() and 'auto' not in tag.inner_text(), tag.inner_text())
        a = ask(page, page, '[tt:mode] which method?')
        shot(page, 'mode-picked')
        over = outside_view(page)
        check('app: fits the visible area (no scrolling to reach the send button)', not over, over)
        blank = blank_icons(page)
        check('app: every icon is drawn', not blank, blank)
        used = a.locator('[data-test-subj="tocharianAiModeUsed"]')
        check('mode: the answer shows the mode it used', used.count() == 1 and used.inner_text() == 'Security investigation', used.inner_text() if used.count() else 'no badge')
        check('mode: the model got that method', 'TT-MODE: Security investigation' in a.inner_text(), a.inner_text()[:200])
        tag.click()
        page.locator('[data-test-subj="tocharianAiMode-auto"]').click()
        page.wait_for_timeout(300)
        check('mode tag: back to automatic', 'auto' in tag.inner_text(), tag.inner_text())

        # ---------------------------------------------------------- on a dashboard, in the flyout
        g = "(time:(from:now-15m,to:now))"
        page.goto(f'{T.kb}/app/dashboards#/view/tt-dash-web?_g={g}', wait_until='domcontentloaded')
        page.locator('[data-test-subj="dashboardPanel"], .dshDashboardGrid__item').first.wait_for(timeout=90_000)
        page.wait_for_timeout(3000)
        page.wait_for_timeout(9000)  # the run watcher checks every 8 s
        check('no "finished" toast for an answer the user already saw', page.locator('.euiToast:has-text("has finished")').count() == 0)
        shot(page, 'dashboard-before')
        url_before = page.url
        filters_before = page.locator('[data-test-subj^="filter-badge"]').count()
        page.click('[data-test-subj="tocharianAiHeaderButton"]')
        fly = page.locator('.tocharianAi__flyout')
        fly.locator('[data-test-subj="tocharianAiInput"]').wait_for(timeout=30_000)

        a = ask(page, fly, '[tt:live] what do the charts show?')
        t = a.inner_text()
        shot(page, 'flyout-live-charts')
        blank = blank_icons(page)
        check('flyout: every icon is drawn', not blank, blank)
        check('live charts: the model saw the charts of the page', 'TT-LIVE' in t and 'Requests over time' in t, t[:300])
        check('live charts: with the numbers they show', 'Facts (computed from every row' in t, t[:300])

        a = ask(page, fly, '[tt:panel dashboard=tt-dash-web panel="Requests over time"] show it')
        card = a.locator(CARD).first
        dp = card.locator('[data-test-subj="tocharianAiDashboardPanel"]')
        ok = dp.count() > 0 and wait_chart(card)
        shot(page, 'flyout-dashboard-panel')
        check('dashboard panel: rendered by the dashboard in the card', ok, card.inner_text()[:200] if card.count() else 'no card')
        if ok:
            n_panels = dp.locator('[data-test-subj="dashboardPanel"], .react-grid-item').count()
            check('dashboard panel: only that panel is shown', n_panels == 1, n_panels)
            check('dashboard panel: no error', card_error(card) is None, card_error(card))
            href = card.locator('a:has-text("Open dashboard")').get_attribute('href') or ''
            m = re.search(r"_g=\(time:\(from:'([^']+)',to:'([^']+)'\)\)", urllib.parse.unquote(href))
            check('Open dashboard carries the card window', bool(m), href)
            line0 = time_line(card)
            brush(page, card)
            shot(page, 'flyout-panel-brushed')
            got = chips(fly)
            check('brush on the panel: range chip above the input', any('Requests over time' in c and '→' in c for c in got), got)
            check('brush on the panel: the card zooms to the range', time_line(card) != line0 and card.locator('[data-test-subj="tocharianAiResetZoom"]').count() == 1, (line0, time_line(card)))
            href2 = card.locator('a:has-text("Open dashboard")').get_attribute('href') or ''
            m2 = re.search(r"_g=\(time:\(from:'([^']+)',to:'([^']+)'\)\)", urllib.parse.unquote(href2))
            check('Open dashboard follows the zoom', bool(m and m2) and m2.groups() != m.groups(), (m and m.groups(), m2 and m2.groups()))
            check('brush on the panel: no action menu', page.locator(MENU).count() == 0)
            card.locator('[data-test-subj="tocharianAiResetZoom"]').click()
            page.wait_for_timeout(800)
            check('Reset range restores the window', time_line(card) == line0, (line0, time_line(card)))

        a = ask(page, fly, '[tt:panel dashboard=tt-dash-web panel="Responses by status"] show it')
        card = a.locator(CARD).first
        ok = card.count() > 0 and wait_chart(card)
        if ok:
            got, menu = click_until_chip(page, fly, card, ys=(0.5, 0.3, 0.7), xs=(0.35, 0.3, 0.4, 0.25))
            shot(page, 'flyout-donut-clicked')
            check('click on a donut slice: value chip', any('http.response.status_code = ' in c for c in got), got)
            check('click on a donut slice: no action menu', not menu)
        else:
            check('donut panel rendered', False, 'no chart')

        a = ask(page, fly, '[tt:panel dashboard=tt-dash-shapes panel="Average size by shape"] show it')
        card = a.locator(CARD).first
        ok = card.count() > 0 and wait_chart(card)
        shot(page, 'flyout-history-panel')
        check('historical panel: rendered, with the data-aware window note', ok and 'showing where the data is' in card.inner_text(), card.inner_text()[:300] if card.count() else 'no card')

        page.wait_for_timeout(9000)
        check('no "finished" toast while the flyout shows the answers', page.locator('.euiToast:has-text("has finished")').count() == 0)
        check('the dashboard page keeps its time (URL _g unchanged)', urllib.parse.unquote(page.url).count('now-15m') == urllib.parse.unquote(url_before).count('now-15m') and 'now-15m' in urllib.parse.unquote(page.url), page.url)
        check('the dashboard page got no filter', page.locator('[data-test-subj^="filter-badge"]').count() == filters_before, page.locator('[data-test-subj^="filter-badge"]').count())
        shot(page, 'dashboard-after')
        # ---------------------------------------------------------- "ask about this panel" in the panel menu
        fly.locator('[data-test-subj="euiFlyoutCloseButton"]').first.click()
        page.wait_for_timeout(800)
        item = page.locator('[data-test-subj="embeddablePanelAction-DATA_AI_ASK_PANEL"]')
        page.locator('.dshDashboardGrid__item, .react-grid-item').first.hover()
        page.wait_for_timeout(800)
        toggle = page.locator('[data-test-subj^="embeddablePanelToggleMenuIcon"]')
        if not item.count() and toggle.count():
            toggle.first.click(force=True)
            page.wait_for_timeout(800)
        more = page.locator('[data-test-subj="embeddablePanelMore-mainMenu"]')
        if not item.count() and more.count():
            more.first.click()
            page.wait_for_timeout(800)
        shot(page, 'panel-menu')
        check('panel menu: the ask entry is there', item.count() > 0, f'{toggle.count()} menu button(s)')
        if item.count():
            item.first.click()
            fly.locator('[data-test-subj="tocharianAiInput"]').wait_for(timeout=30_000)
            a = ask(page, fly, '[tt:panel_context] explain this panel')
            t = a.inner_text()
            shot(page, 'panel-asked')
            check('panel menu: the question carries the panel and its data', 'TT-PANEL' in t and 'Facts (computed from every row' in t, t[:300])
        # ---------------------------------------------------------- Discover: the document tab
        n_err = len(errors)
        page.goto(f"{T.kb}/app/discover#/?_a=(index:'dv-tt-web')&_g=(time:(from:now-30d,to:now))", wait_until='domcontentloaded')
        page.locator('[data-test-subj="docTableExpandToggleColumn"]').first.click(timeout=90_000)
        tab = page.locator('[data-test-subj="docViewerTab-doc_view_tocharian_ai"]')
        tab.first.click(timeout=30_000)
        doc = page.locator('[data-test-subj="tocharianAiDocTab"]')
        try:
            doc.wait_for(timeout=30_000)
        except PwTimeout:
            pass
        shot(page, 'discover-doc-tab')
        check('Discover: the document tab renders', doc.count() == 1 and 'tt-web-live' in doc.inner_text(), (doc.inner_text()[:200] if doc.count() else 'no tab content', errors[n_err:][:2]))
        check('no uncaught page errors', not errors, errors[:3])
    except Exception as e:  # a broken step: screenshot it and fail
        try:
            shot(page, 'failure')
        except Exception:
            pass
        check(f'ui run completed ({type(e).__name__})', False, str(e)[:500])
    finally:
        browser.close()
check.done()
