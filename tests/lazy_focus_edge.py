"""Run with python tests/lazy_focus_edge.py PORTABLE_DIR EVIDENCE_DIR [light|dark] [keyboard|mouse|normal|resize|resize-mouse].

Uses an existing Playwright installation, headless Edge and the portable Node runtime.
"""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from urllib.request import urlopen

from playwright.sync_api import expect, sync_playwright


def tab_to(page, target, limit):
    for steps in range(limit + 1):
        if target.evaluate("el => el === document.activeElement"):
            return steps
        if steps < limit:
            page.keyboard.press("Tab")
    raise AssertionError(page.evaluate("document.activeElement.outerHTML.slice(0, 200)"))


def capture_state(page, path):
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert not page.evaluate(r"""() => [document.body.innerText, ...Array.from(
        document.querySelectorAll('[title],[aria-label],[placeholder]')).flatMap(
        e => ['title','aria-label','placeholder'].map(k => e.getAttribute(k)))]
        .some(x => x && /[\u3400-\u9fff]/.test(x))""")
    page.screenshot(path=path, animations="disabled")


def check(page, base, board, output, theme, mode):
    def capture(name, region):
        hits = region.evaluate(r"""el => [el.textContent, ...[el, ...el.querySelectorAll('*')]
            .flatMap(x => ['title','aria-label','placeholder'].map(a => x.getAttribute(a)))]
            .filter(s => s && /[\u3400-\u9fff]/.test(s))""")
        assert not hits, hits
        for width, height in [(1500, 950), (640, 800)]:
            page.set_viewport_size(dict(width=width, height=height))
            expect(region).to_be_in_viewport()
            capture_state(page, output / f"{theme}-{name}-{width}.png")
        page.set_viewport_size(dict(width=1500, height=950))

    page.route("**/*", lambda route: route.continue_() if route.request.url.startswith(base + "/")
               else route.abort())
    page.add_init_script(f"""
        localStorage.ohmwatch_ui_locale = 'en';
        localStorage.ohmwatch_ui_theme = '{theme}';
        localStorage.ohmwatch_ui_recent_projects = JSON.stringify([{json.dumps(str(board))}]);
    """)
    calls = []
    page.on("request", lambda r: calls.append(r.url) if re.search(
        r"/api/(updates?/check|models-catalog)", r.url) or not r.url.startswith(base + "/") else None)
    page.goto(base)
    recent = page.locator(".recent-board:visible").filter(has_text="rev2").first
    recent.wait_for()
    if mode == "normal":
        page.wait_for_timeout(10500)
        models = page.locator("button[title='AI Model Settings (Optional)']").first
        models.click()
        expect(page.locator("dialog[open]")).to_contain_text("Offline · 16 providers")
        page.keyboard.press("Escape")
        expect(models).to_be_focused()
        assert not calls, calls
    tab_to(page, recent, 120)
    with page.expect_response(lambda r: r.url.endswith("/scan")) as scan:
        page.keyboard.press("Enter")
    assert scan.value.status == 200
    trigger = page.locator(".revision-trigger")
    trigger.wait_for()
    if mode in ("resize", "resize-mouse"):
        page.locator("button[title^='All Findings']").first.click()
        opener = page.get_by_role("button", name="Controlled Fix", exact=True)
        toggle = page.get_by_role("button", name="Review details and tools")
        tab_to(page, opener, 220)
        page.keyboard.press("Enter")
        expect(page.locator("h2.panel-focus-title")).to_be_focused()
        if mode == "resize-mouse":
            page.locator(".animate-backdrop-enter button:has(svg.lucide-x)").first.click()
        else:
            page.keyboard.press("Escape")
        for name, width, height, target in [
            ("restored", 1500, 950, opener),
            ("collapsed", 640, 800, toggle),
            ("wide", 1500, 950, toggle),
        ]:
            page.set_viewport_size(dict(width=width, height=height))
            expect(toggle).to_have_attribute("aria-expanded", str(width == 1500).lower())
            expect(target).to_be_focused()
            expect(target).to_be_in_viewport()
            capture_state(page, output / f"{theme}-{mode}-{name}.png")
            print(name, target.evaluate("e => [e.innerText, getComputedStyle(e).outline]"))
            if mode == "resize" or name != "restored":
                assert target.evaluate("e => getComputedStyle(e).outlineStyle === 'solid' && parseFloat(getComputedStyle(e).outlineWidth) >= 2")
        trigger.focus()
        page.set_viewport_size(dict(width=640, height=800))
        expect(toggle).to_have_attribute("aria-expanded", "false")
        expect(trigger).to_be_focused()
        tab_to(page, toggle, 220)
        page.keyboard.press("Enter")
        expect(opener).to_be_visible()
        expect(toggle).to_be_focused()
        page.keyboard.press("Tab")
        assert page.evaluate("!!document.activeElement.closest('[data-review-tools]')")
        page.set_viewport_size(dict(width=1500, height=950))
        expect(opener).to_be_visible()
        assert not calls, calls
        return
    if mode == "normal":
        for section, label in (("All Findings", "Controlled Fix"),
                               ("Datasheets", "Add chip from PDF"),
                               ("Datasheets", "Export redacted contribution")):
            page.locator(f"button[title^='{section}']").first.click()
            opener = page.get_by_role("button", name=label).first
            opener.wait_for()
            tab_to(page, opener, 220)
            heading = page.locator("h2.panel-focus-title")
            for key in ("Escape", "Enter"):
                page.keyboard.press("Enter")
                expect(heading).to_be_focused()
                heading.dispatch_event("keydown", dict(key="Escape", isComposing=True))
                expect(heading).to_be_focused()
                if key == "Enter":
                    page.keyboard.press("Tab")
                    expect(page.locator(".animate-backdrop-enter button:has(svg.lucide-x)").first).to_be_focused()
                page.keyboard.press(key)
                expect(heading).to_have_count(0)
                expect(opener).to_be_focused()
                assert opener.evaluate("e => e.matches(':focus-visible') && parseFloat(getComputedStyle(e).outlineWidth) >= 2")
            print(label, "Escape and Close restored focus")
        assert not calls, calls
        return
    tab_to(page, trigger, 120)
    pattern = "**/RevisionPanel-*.js"
    blocked = []

    def interrupt(route):
        blocked.append(route.request.url)
        route.abort("failed")

    page.route(pattern, interrupt)
    page.keyboard.press("Enter")
    card = page.get_by_role("alert").filter(has_text="Retry")
    card.wait_for()
    assert len(blocked) == 1
    retry = card.get_by_role("button", name="Retry", exact=True)
    expect(retry).to_be_focused()
    page.keyboard.press("Tab")
    expect(card.get_by_role("button", name="Close")).to_be_focused()
    page.keyboard.press("Enter")
    expect(card).to_have_count(0)
    expect(trigger).to_be_focused()
    print("error Close returned to Compare")
    page.keyboard.press("Enter")
    card.wait_for()
    assert len(blocked) == 2
    print("aborted", blocked[0], "Retry Tabs", tab_to(page, retry, 1))
    expect(retry).to_be_focused()
    print("outline", retry.evaluate("e => getComputedStyle(e).outline"))
    assert retry.evaluate("e => e.matches(':focus-visible') && parseFloat(getComputedStyle(e).outlineWidth) >= 2")
    capture("error", card)
    page.evaluate("""() => {
        const observer = new MutationObserver(() => {
            if (!document.querySelector('.revision-panel[open]')) return;
            window.firstFocus = document.activeElement.matches('h2#revision-title[tabindex="-1"]');
            observer.disconnect();
        });
        observer.observe(document.body, {subtree: true, childList: true, attributes: true, attributeFilter: ['open']});
    }""")
    page.unroute(pattern, interrupt)
    with page.expect_response(lambda r: r.url == blocked[0]) as response:
        if mode == "mouse":
            retry.click()
        else:
            page.keyboard.press("Enter")
    assert response.value.status == 200
    expect(card).to_have_count(0)
    dialog = page.locator(".revision-panel[open]")
    expect(dialog).to_contain_text(re.compile("rev2", re.I))
    title = dialog.locator("h2#revision-title")
    assert page.evaluate("window.firstFocus === true")
    expect(title).to_be_focused()
    print("direct", mode, title.evaluate("e => [e.outerHTML, getComputedStyle(e).outline]"))
    assert title.evaluate("e => parseFloat(getComputedStyle(e).outlineWidth) >= 2")
    capture("recovered", dialog)
    page.keyboard.press("Escape")
    expect(page.locator(".revision-panel")).to_have_count(0)
    expect(trigger).to_be_focused()
    print("retry 200, title focused, Escape returned to Compare")
    page.keyboard.press("Enter")
    expect(title).to_be_focused()
    page.keyboard.press("Tab")
    expect(dialog.locator("header button")).to_be_focused()
    print("title -> Tab -> Close")
    page.keyboard.press("Enter")
    expect(page.locator(".revision-panel")).to_have_count(0)
    expect(trigger).to_be_focused()
    print("normal open and close returned to Compare")

    # Circuit Lab normally stays mounted while hidden. A failed instance must
    # release focus on dismissal and request a fresh chunk when opened again.
    circuit = page.locator(".stage-nav button").filter(has_text="Circuit")
    tab_to(page, circuit, 150)
    blocked.clear()
    page.route("**/CircuitLab-*.js", interrupt)
    for attempt in (1, 2):
        page.keyboard.press("Enter")
        expect(retry).to_be_focused()
        assert len(blocked) == attempt
        page.keyboard.press("Tab")
        expect(card.get_by_role("button", name="Close")).to_be_focused()
        page.keyboard.press("Enter")
        expect(card).to_have_count(0)
        expect(circuit).to_be_focused()
    print("Circuit Lab failed twice, Close returned to Circuit both times")

    # A custom overlay has no native dialog focus restoration. Exercise the
    # suspended retry and subsequent unmount separately.
    tab_to(page, page.locator("button[title='Datasheets']"), 180)
    page.keyboard.press("Enter")
    def check_overlay(trigger, pattern):
        trigger.wait_for()
        tab_to(page, trigger, 200)
        blocked.clear()
        page.route(pattern, interrupt)
        page.keyboard.press("Enter")
        expect(retry).to_be_focused()
        assert len(blocked) == 1
        page.unroute(pattern, interrupt)
        with page.expect_response(lambda r: r.url == blocked[0]) as response:
            page.keyboard.press("Enter")
        assert response.value.status == 200
        close = page.locator(".animate-backdrop-enter button:has(svg.lucide-x)").first
        close.wait_for()
        heading = page.locator(".animate-backdrop-enter h2.panel-focus-title")
        expect(heading).to_be_focused()
        print(pattern, heading.evaluate("e => e.outerHTML"))
        page.keyboard.press("Tab")
        expect(close).to_be_focused()
        page.keyboard.press("Enter")
        expect(close).to_have_count(0)
        expect(trigger).to_be_focused()
        print(pattern, "retry 200 and custom overlay Close returned to trigger")

    check_overlay(page.get_by_role("button", name="Add chip from PDF"), "**/DatasheetCompilerModal-*.js")
    # Planning temporarily disables its button, so capture must precede the request.
    tab_to(page, page.locator("button[title^='All Findings']"), 180)
    page.keyboard.press("Enter")
    check_overlay(page.get_by_role("button", name="Controlled Fix", exact=True), "**/FixPlanModal-*.js")


def main():
    app = Path(sys.argv[1]).resolve() / "OhmWatch"
    resources = app / "resources"
    output = Path(sys.argv[2]).resolve()
    output.mkdir(parents=True, exist_ok=True)
    theme = sys.argv[3] if len(sys.argv) > 3 else "light"
    mode = sys.argv[4] if len(sys.argv) > 4 else "keyboard"
    assert mode in ("keyboard", "mouse", "normal", "resize", "resize-mouse")
    assert theme in ("light", "dark")
    env = dict(os.environ, OHMWATCH_UI_ROOT=str(app), OHMWATCH_REPO_ROOT=str(resources),
               OHMWATCH_STATE_DIR=str(output / "state"), OHMWATCH_UI_PORT="0",
               LOCALAPPDATA=str(output), USERPROFILE=str(output), NODE_PATH="")
    guard_log = output / "external-fetch.log"
    guard_log.write_text("", encoding="utf8")
    env.update(NODE_OPTIONS=f'--require="{Path(__file__).with_name("offline_guard.cjs").resolve().as_posix()}"',
               OHMWATCH_GUARD_LOG=str(guard_log))
    server = subprocess.Popen([resources / "runtime/node.exe", resources / "server/ohmwatch-server.mjs"],
                              cwd=app, env=env, creationflags=subprocess.CREATE_NO_WINDOW,
                              stdout=subprocess.PIPE, text=True)
    try:
        port = int(server.stdout.readline().rsplit(":", 1)[1])
        base = f"http://127.0.0.1:{port}"
        with urlopen(base + "/api/health", timeout=10) as response:
            assert json.load(response)["ok"]
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel="msedge", headless=True)
            page = browser.new_page(viewport=dict(width=1500, height=950))
            check(page, base, resources / "showcase/stm32f103-minidev/rev2", output, theme, mode)
            browser.close()
    finally:
        server.terminate()
        server.wait(timeout=10)
    assert not guard_log.read_text(), guard_log.read_text()


if __name__ == "__main__":
    main()
