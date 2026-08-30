#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# Takes the documentation's screenshots (names and rules: docs/development/documentation-style.md)
# on a stack prepared by setup.py, in light and dark. Runs in tools/tests/ui/Dockerfile's image.
# Kibana picks its theme from the browser's colour scheme when a page loads, so every picture is
# taken in two browser contexts; conversations are reopened by URL, so the model answers once.
# usage: STACK_ENV=<stack.env> OUT_DIR=<dir> [ONLY=step,step] shots.py   (steps: see STEPS)
import os, re, sys, time, traceback
from playwright.sync_api import sync_playwright, TimeoutError as PwTimeout

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'tests'))
from lib import target  # noqa: E402

T = target(sys.argv)
OUT = os.environ.get('OUT_DIR', '/out')
ONLY = {n for n in os.environ.get('ONLY', '').split(',') if n}
W, H, PAD, MAXW, NARROW = 1440, 900, 24, 880, 1200
LOGS_DASHBOARD = 'edf84fe0-e1a0-11e7-b6d5-4dc382ef7f5b'  # [Logs] Web Traffic (sample data)
DASH_URL = f"{T.kb}/app/dashboards#/view/{LOGS_DASHBOARD}?_g=(time:(from:now-7d,to:now))"
APP = f'{T.kb}/app/tocharianAi'
FLY = '.tocharianAi__flyout'
done, failed = [], []


def settle(page, ms=1200):
    page.wait_for_timeout(ms)


def scroll_to(target):
    try:
        target.scroll_into_view_if_needed(timeout=8000)
    except PwTimeout:  # the stability check can stall
        target.evaluate("(e) => e.scrollIntoView({block: 'nearest'})")


def save(page, name, mode, target=None):
    """the whole window, or `target` (a locator) with a margin, at most MAXW wide"""
    path = os.path.join(OUT, f'{name}.{mode}.png')
    if target is None:
        page.screenshot(path=path)
        return
    scroll_to(target)
    settle(page, 400)
    b = target.bounding_box()
    narrow = b['width'] + 2 * PAD > MAXW
    if narrow:  # let the page lay itself out narrower instead of cutting the picture
        page.set_viewport_size({'width': NARROW, 'height': H})
        settle(page, 1500)
        scroll_to(target)
        settle(page, 400)
        b = target.bounding_box()
    vw = NARROW if narrow else W
    x, y = max(0, b['x'] - PAD), max(0, b['y'] - PAD)
    w, h = min(b['width'] + 2 * PAD, MAXW, vw - x), min(b['height'] + 2 * PAD, H - y)
    page.screenshot(path=path, clip={'x': x, 'y': y, 'width': w, 'height': h})
    if narrow:
        page.set_viewport_size({'width': W, 'height': H})
        settle(page, 1000)


def save_span(page, name, mode, first, last):
    """from the top of `first` to the bottom of `last` (same column), laid out in the narrow window"""
    page.set_viewport_size({'width': NARROW, 'height': H})
    settle(page, 1500)
    scroll_to(first)
    settle(page, 400)
    a, b = first.bounding_box(), last.bounding_box()
    x, y = max(0, min(a['x'], b['x']) - PAD), max(0, a['y'] - PAD)
    w = min(max(a['x'] + a['width'], b['x'] + b['width']) - x + PAD, MAXW, NARROW - x)
    h = min(b['y'] + b['height'] - y + PAD, H - y)
    page.screenshot(path=os.path.join(OUT, f'{name}.{mode}.png'), clip={'x': x, 'y': y, 'width': w, 'height': h})
    page.set_viewport_size({'width': W, 'height': H})
    settle(page, 1000)


def login(page):
    page.goto(f'{T.kb}/login', wait_until='domcontentloaded')
    page.fill('[data-test-subj="loginUsername"]', T.admin[0])
    page.fill('[data-test-subj="loginPassword"]', T.admin[1])
    page.click('[data-test-subj="loginSubmit"]')
    page.wait_for_url(lambda u: '/login' not in u, timeout=90_000)


def idle(page, timeout=60_000):
    """Kibana's own loading indicator (the spinning logo) has stopped"""
    page.locator('[data-test-subj="globalLoadingIndicator-hidden"]').wait_for(state='attached', timeout=timeout)
    settle(page, 1000)


def wait_idle(page, timeout):
    end = time.monotonic() + timeout / 1000
    while page.evaluate('() => !!document.querySelector(".tocharianAi__a .euiLoadingSpinner")'):
        if time.monotonic() > end:
            raise PwTimeout('answer did not finish')
        page.wait_for_timeout(500)


def ask(page, scope, q, timeout=300_000):
    answers = scope.locator('[data-test-subj="tocharianAiAnswer"]')
    n = answers.count()
    box = scope.locator('[data-test-subj="tocharianAiInput"]')
    send = scope.locator('[data-test-subj="tocharianAiSend"]')
    for _ in range(20):  # a re-render (e.g. when the dashboard check ends) can empty the box again
        box.click()
        box.fill(q)
        page.wait_for_timeout(400)
        if box.input_value() == q and send.is_enabled():
            try:
                send.click(timeout=3000)
            except PwTimeout:  # the stability check can stall; the button is there and enabled
                send.click(force=True)
            break
    else:
        raise PwTimeout('could not send the question')
    answers.nth(n).wait_for(timeout=timeout)
    wait_idle(page, timeout)
    settle(page, 2500)
    return answers.nth(n)


def top_of_turn(answer):
    """scrolls the chat so the question of this answer is at the top"""
    answer.evaluate("""(a) => { let q = a; while (q && !q.classList?.contains('tocharianAi__q')) q = q.previousElementSibling;
                               (q || a).scrollIntoView({block: 'start'}); }""")
    answer.page.wait_for_timeout(600)


def open_app_conversation(page, url):
    page.goto(url, wait_until='domcontentloaded')
    page.locator('[data-test-subj="tocharianAiAnswer"]').last.wait_for(timeout=60_000)
    settle(page, 2500)
    return page.locator('[data-test-subj="tocharianAiAnswer"]').last


def open_flyout(page):
    page.goto(DASH_URL, wait_until='domcontentloaded')
    page.locator('[data-test-subj="dashboardPanel"], .dshDashboardGrid__item').first.wait_for(timeout=90_000)
    settle(page, 6000)
    page.click('[data-test-subj="tocharianAiHeaderButton"]')
    fly = page.locator(FLY)
    fly.locator('[data-test-subj="tocharianAiInput"]').wait_for(timeout=60_000)
    settle(page, 3000)
    return fly


def evidence_panel(page, answer):
    answer.locator('.euiBadge', has_text='E1').first.click()
    ev = page.locator('.tocharianAi__evidence').last
    ev.wait_for(timeout=20_000)
    settle(page, 1500)
    return ev


# ------------------------------------------------------------------------------------- pictures
# each takes {'light': page, 'dark': page} and saves both pictures

def app_chat(P):
    """first-question, evidence, conversations: one conversation in the app"""
    L = P['light']
    L.goto(APP, wait_until='domcontentloaded')
    L.locator('[data-test-subj="tocharianAiInput"]').wait_for(timeout=60_000)
    a = ask(L, L, 'In kibana_sample_data_logs, how many requests returned response code 404 in the last 7 days, and which 5 URLs caused most of them?')
    url = L.url
    for mode, page in P.items():
        a = a if page is L else open_app_conversation(page, url)
        top_of_turn(a)
        save(page, 'first-question', mode)
        save(page, 'evidence', mode, evidence_panel(page, a))
        page.keyboard.press('Escape')
        # only the list, from New conversation to the last row: the whole sidebar is a tall empty strip
        nav = page.locator('.tocharianAi__nav')
        if nav.count() and nav.locator('.tocharianAi__navRow').count():
            save_span(page, 'conversations', mode, nav.first.locator('.euiButton').first, nav.first.locator('.tocharianAi__navRow').last)
    done.extend(['first-question', 'evidence', 'conversations'])


def dashboard(P):
    """dashboard-flyout, dashboard-insights, context-preview, answer-panel: in the flyout on a dashboard"""
    for mode, page in P.items():
        fly = open_flyout(page)
        hint = fly.locator('[data-test-subj="tocharianAiDashHint"]')
        for _ in range(120):  # until the dashboard check has finished
            if hint.count() and 'Checking' not in hint.first.inner_text():
                break
            settle(page, 1000)
        settle(page, 1500)
        if hint.count():
            save(page, 'dashboard-insights', mode, hint.first)
        a = ask(page, fly, 'Which five destination countries received the most requests that ended in an error this week? Show them as a bar chart.')
        top_of_turn(a)
        chart = a.locator('[data-test-subj="tocharianAiVisual"]')
        if chart.count():  # the chart is the point of the picture: keep it in view
            chart.first.evaluate("(c) => c.scrollIntoView({block: 'end'})")
            settle(page, 3000)
        save(page, 'dashboard-flyout', mode)
        fly.locator('[data-test-subj="tocharianAiSeeButton"]').first.click()
        modal = page.locator('[data-test-subj="tocharianAiSeeModal"]')
        modal.wait_for(timeout=30_000)
        settle(page, 2000)
        save(page, 'context-preview', mode, modal)
        page.keyboard.press('Escape')
        settle(page)
        a = ask(page, fly, 'Show me the response codes over time panel and tell me when errors peaked.')
        card = a.locator('[data-test-subj="tocharianAiVisual"]').first
        if card.count():
            card.wait_for(timeout=60_000)
            settle(page, 8000)  # the dashboard renders the panel inside the card
            save(page, 'answer-panel', mode, card)
    done.extend(['dashboard-insights', 'dashboard-flyout', 'context-preview', 'answer-panel'])


def masking(P):
    L = P['light']
    L.goto(APP, wait_until='domcontentloaded')
    L.locator('[data-test-subj="tocharianAiInput"]').wait_for(timeout=60_000)
    a = ask(L, L, 'Which five customers spent the most in the e-commerce data, and what are their e-mail addresses?')
    url = L.url
    for mode, page in P.items():
        a = a if page is L else open_app_conversation(page, url)
        top_of_turn(a)
        save(page, 'masking', mode, a)
    done.append('masking')


def confirm(P):
    """confirm-dashboard, confirm-case: proposals in read-write mode (not confirmed)"""
    L = P['light']
    L.goto(APP, wait_until='domcontentloaded')
    L.locator('[data-test-subj="tocharianAiInput"]').wait_for(timeout=60_000)
    L.get_by_text('Read-write', exact=True).first.click()
    settle(L)
    a1 = ask(L, L, 'Create a dashboard "Web errors" from the sample web logs: errors per day as a line chart and errors by country as a bar chart.')
    a2 = ask(L, L, 'Open a case "Error spike in web logs" with severity medium that summarises what you found.')
    url = L.url
    for mode, page in P.items():
        if page is not L:
            open_app_conversation(page, url)
            a1, a2 = page.locator('[data-test-subj="tocharianAiAnswer"]').nth(0), page.locator('[data-test-subj="tocharianAiAnswer"]').nth(1)
        save(page, 'confirm-dashboard', mode, a1)
        save(page, 'confirm-case', mode, a2)
    done.extend(['confirm-dashboard', 'confirm-case'])


def catalog(P):
    for mode, page in P.items():
        page.goto(f'{APP}/catalog/kibana_sample_data_logs', wait_until='domcontentloaded')
        page.get_by_text('Understood').first.wait_for(timeout=60_000)
        settle(page, 3000)
        save(page, 'dataset-profile', mode)
        page.goto(f'{APP}/catalog/kibana_sample_data_ecommerce', wait_until='domcontentloaded')
        only = page.get_by_text(re.compile(r'^Only sensitive fields')).first
        only.wait_for(timeout=60_000)
        settle(page, 2000)
        only.click()
        settle(page, 1500)
        save(page, 'field-sensitivity', mode, page.locator('.euiFlyout table').first)
        page.goto(f'{APP}/catalog', wait_until='domcontentloaded')
        kn = page.get_by_text(re.compile(r'^Knowledge \(\d+\)$')).first
        kn.wait_for(timeout=60_000)
        settle(page, 2500)
        save_span(page, 'knowledge', mode, kn, kn.locator('xpath=following::table[1]'))
    done.extend(['dataset-profile', 'field-sensitivity', 'knowledge'])


def discover(P):
    for mode, page in P.items():
        # the sample web logs: their field meanings are confirmed in setup.py
        page.goto(f"{T.kb}/app/discover#/?_a=(index:'90943e30-9a47-11e8-b64d-95841ca0b247')&_g=(time:(from:now-7d,to:now))", wait_until='domcontentloaded')
        toggle = page.locator('[data-test-subj="docTableExpandToggleColumn"]').first
        toggle.wait_for(timeout=90_000)
        settle(page, 3000)
        toggle.click()
        fly = page.locator('[data-test-subj="docViewerFlyout"], .euiFlyout').last
        fly.wait_for(timeout=30_000)
        fly.get_by_role('tab', name='Tocharian AI').click()
        doc = fly.locator('[data-test-subj="tocharianAiDocTab"]')
        doc.wait_for(timeout=30_000)
        settle(page, 3000)
        # the flyout from its top to the fourth field row
        a, b = fly.bounding_box(), doc.locator('tbody tr').nth(3).bounding_box()
        page.screenshot(path=os.path.join(OUT, f'discover-tab.{mode}.png'),
                        clip={'x': a['x'], 'y': a['y'], 'width': min(a['width'], MAXW), 'height': b['y'] + b['height'] + 1 - a['y']})
        page.keyboard.press('Escape')
    done.append('discover-tab')


def investigation(P):
    L = P['light']
    L.goto(APP, wait_until='domcontentloaded')
    L.locator('[data-test-subj="tocharianAiInput"]').wait_for(timeout=60_000)
    L.get_by_text('Background investigation', exact=True).first.click()
    settle(L)
    a = ask(L, L, 'Investigate the 503 errors in the sample web logs over the last 7 days: when they happen, which hosts and URLs, and whether anything else changed at the same time.', timeout=900_000)
    url = L.url
    for mode, page in P.items():
        a = a if page is L else open_app_conversation(page, url)
        top_of_turn(a)
        save(page, 'investigation-report', mode)
    done.append('investigation-report')


def clean_conversations():
    """a fresh list: the pictures show only the conversations taken for them"""
    st, r = T.call('GET', f'/internal/{T.api}/conversations')
    for c in (r.get('conversations') or []) if st == 200 else []:
        T.call('DELETE', f"/internal/{T.api}/conversations/{c['id']}")


def settings(P):
    for mode, page in P.items():
        page.goto(f'{T.kb}/app/management/kibana/tocharianAi', wait_until='domcontentloaded')
        m = page.get_by_text('Models', exact=True).first
        m.wait_for(timeout=60_000)
        settle(page, 2500)
        save(page, 'settings-model', mode, m.locator('xpath=ancestor::*[contains(@class,"euiPanel")][1]'))
        lic = page.get_by_text('License', exact=True).last
        save(page, 'license', mode, lic.locator('xpath=ancestor::*[contains(@class,"euiPanel")][1]'))
    # read-write limited to one role and three kinds of change (an example: the role need not exist)
    A = f'/internal/{T.api}/config'
    T.call('PUT', A, {'allowReadWrite': True, 'readWriteRoles': ['soc_analyst'], 'readWriteChanges': ['dashboards', 'cases', 'alerts']})
    try:
        for mode, page in P.items():
            page.goto(f'{T.kb}/app/management/kibana/tocharianAi', wait_until='domcontentloaded')
            w = page.locator('h3', has_text='Writes').first
            w.wait_for(timeout=60_000)
            settle(page, 2500)
            save(page, 'read-write', mode, w.locator('xpath=ancestor::*[contains(concat(" ", @class, " "), " euiDescribedFormGroup ")][1]'))
    finally:
        T.call('PUT', A, {'readWriteRoles': [], 'readWriteChanges': ['documents', 'dashboards', 'cases', 'alerts', 'rules']})
    done.extend(['settings-model', 'license', 'read-write'])


def audit(P):
    st, r = T.call('GET', '/api/saved_objects/_find?type=dashboard&search_fields=title&search=Tocharian*&per_page=10')
    dash = next((d for d in r.get('saved_objects', []) if 'activity' in d['attributes']['title'].lower() or 'audit' in d['attributes']['title'].lower()),
                (r.get('saved_objects') or [None])[0])
    if not dash:
        raise RuntimeError(f'no built-in dashboard ({st})')
    for mode, page in P.items():
        page.goto(f"{T.kb}/app/dashboards#/view/{dash['id']}?_g=(time:(from:now-3h,to:now))", wait_until='domcontentloaded')
        page.locator('[data-test-subj="dashboardPanel"], .dshDashboardGrid__item').first.wait_for(timeout=90_000)
        fly = page.locator(FLY)
        if fly.count():  # left open by an earlier step
            fly.locator('[data-test-subj="euiFlyoutCloseButton"]').first.click()
        settle(page, 8000)
        idle(page)
        page.mouse.move(W - 5, H - 5)  # no panel hover toolbar
        settle(page, 800)
        save(page, 'audit-dashboards', mode)
    done.append('audit-dashboards')


STEPS = [('confirm', confirm), ('masking', masking), ('investigation', investigation), ('dashboard', dashboard), ('app', app_chat), ('catalog', catalog),
         ('discover', discover), ('settings', settings), ('audit', audit)]

with sync_playwright() as pw:
    browser = pw.chromium.launch(args=['--no-sandbox'])
    P = {}
    for mode in ('light', 'dark'):
        ctx = browser.new_context(viewport={'width': W, 'height': H}, device_scale_factor=2, timezone_id='UTC', locale='en-US', color_scheme=mode)
        P[mode] = ctx.new_page()
        login(P[mode])
    # Kibana follows the browser's colour scheme
    st = P['light'].evaluate("""async () => (await fetch('/internal/security/user_profile/_data', {method: 'POST',
        headers: {'kbn-xsrf': 't', 'x-elastic-internal-origin': 'kibana', 'content-type': 'application/json'},
        body: JSON.stringify({userSettings: {darkMode: 'system'}})})).status""")
    print(f'user profile darkMode=system: {st}', flush=True)
    if not ONLY:
        clean_conversations()
    for key, fn in STEPS:
        if ONLY and key not in ONLY:
            continue
        print(f'-- {key}', flush=True)
        try:
            fn(P)
        except Exception as e:  # one broken picture must not stop the rest
            failed.append(f'{key}: {type(e).__name__}: {str(e)[:300]}')
            traceback.print_exc()
            for mode, page in P.items():
                try:
                    page.screenshot(path=os.path.join(OUT, f'_failed-{key}.{mode}.png'))
                except Exception:
                    pass
    browser.close()

print(f'taken: {", ".join(done) or "none"}')
for f in failed:
    print(f'FAILED {f}')
sys.exit(1 if failed else 0)
