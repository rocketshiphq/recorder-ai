"""Real Chromium regression for Meet's native and ARIA Join controls.

Run with Playwright and its Chromium installed; all requests are locally fulfilled.
"""
import asyncio
from unittest.mock import AsyncMock, patch
from playwright.async_api import async_playwright
import providers


async def active_call_case(browser):
    room = 'https://meet.google.com/abc-defg-hij'
    page = await browser.new_page()
    await page.route('**/*', lambda route: route.fulfill(content_type='text/html', body='<body></body>'))
    await page.goto(room + '?authuser=0')
    leave = '<button aria-label="Leave call">Leave</button>'
    people = '<button aria-label="Show everyone">People</button>'
    for html, expected in [(leave, False), (people, False), (leave + '<div hidden>' + people + '</div>', False),
                           (leave + people, True)]:
        await page.set_content(html)
        assert await providers.active_meet_controls(page, room) is expected
        assert not (await providers.observe(page, 'meet', for_entry=True))['in_call']
    assert not await providers.active_meet_controls(page, 'https://meet.google.com/xyz-aaaa-bbb')
    await page.close()
    print('PASS Meet: same-room toolbar confirms ongoing capture only')


async def captcha_cases(browser):
    badge = '<iframe title="reCAPTCHA" style="width:256px;height:60px" srcdoc="Privacy - Terms"></iframe>'
    cases = [
        ('passive badge', badge, False),
        ('checkbox', '<iframe title="reCAPTCHA" srcdoc="&lt;span id=recaptcha-anchor role=checkbox&gt;I am not a robot&lt;/span&gt;"></iframe>', True),
        ('challenge', '<iframe title="reCAPTCHA challenge" srcdoc="Select the matching images"></iframe>', True),
        ('challenge frame path', '<iframe src="https://www.google.com/recaptcha/enterprise/bframe" srcdoc="Select images"></iframe>', True),
        ('hidden challenge', badge + '<iframe hidden title="reCAPTCHA challenge"></iframe>', False),
        ('verification text', 'Verify you are human', True),
    ]
    for label, html, expected in cases:
        page = await browser.new_page()
        await page.route('**/*', lambda route: route.abort())
        await page.set_content('<body>Ready to join? <button>Join now</button>' + html + '</body>')
        await page.wait_for_load_state('load')
        state = await providers.observe(page, 'meet')
        assert state['blocked'] is expected, label
        await page.close()
        print(f'PASS CAPTCHA: {label}', flush=True)
    page = await browser.new_page()
    await page.set_content(badge)
    assert (await providers.observe(page, 'teams'))['blocked'] is True
    await page.close()
    print('PASS CAPTCHA: other provider detection unchanged', flush=True)


async def admission_gate_cases(browser):
    for message, code in (
        ('<p>Sign in to join</p>', 'provider_sign_in_required'),
        ('<p>Verify you are human</p>', 'provider_verification_required'),
        ('<p>Automated bots aren&#39;t allowed</p>', 'provider_automation_blocked'),
        ('<div role="dialog">Someone is taking notes</div>', 'provider_notes_consent_required'),
    ):
        page = await browser.new_page()
        html = f"""<button onclick="this.remove(); document.querySelector('main').append(document.querySelector('template').content.cloneNode(true))">Ask to join</button>
            <main></main><template>{message}</template>"""
        await page.route('**/*', lambda route: route.fulfill(status=200, content_type='text/html', body=html))
        callback = AsyncMock()
        authorize_entry = AsyncMock()
        try:
            await providers.prepare_and_join(page, {
                'provider': 'meet', 'meeting_url': 'https://meet.google.com/abc-defg-hij',
                'display_name': 'Synthetic test', 'admission_timeout_seconds': 8,
            }, callback, lambda: False, authenticated_google=True, authorize_entry=authorize_entry)
        except RuntimeError as error:
            assert str(error) == code, (code, str(error))
        else:
            raise AssertionError(f'Provider gate did not stop entry: {code}')
        callback.assert_awaited_once_with('requesting_entry')
        assert authorize_entry.await_count == 2  # Before opening the room and before the join click.
        assert await page.get_by_role('button', name='Ask to join').count() == 0
        await page.close()
        print(f'PASS provider gate after click: {code}', flush=True)


async def admission_race_case(browser):
    page = await browser.new_page()
    navigations = []
    html = """<body data-attempts="0">
        <button onclick="document.body.dataset.attempts = Number(document.body.dataset.attempts) + 1;
            document.querySelector('main').textContent = 'Your request to join was denied';
            setTimeout(() => {
                document.querySelector('main').textContent = 'In the call';
                document.querySelector('main').setAttribute('data-participant-id', 'admitted-participant');
                this.hidden = true;
            }, 2200)">Ask to join</button><main>Ready to join?</main></body>"""

    async def route_request(route):
        if route.request.is_navigation_request():
            navigations.append(route.request.url)
            await route.fulfill(status=200, content_type='text/html', body=html)
        else:
            await route.abort()

    await page.route('**/*', route_request)
    callback = AsyncMock()
    authorize_entry = AsyncMock()
    url = 'https://meet.google.com/abc-defg-hij'
    await providers.prepare_and_join(page, {
        'provider': 'meet', 'meeting_url': url,
        'display_name': 'Synthetic test', 'admission_timeout_seconds': 8,
    }, callback, lambda: False, authenticated_google=True, authorize_entry=authorize_entry)
    assert navigations == [url]
    assert await page.locator('body').get_attribute('data-attempts') == '1'
    assert await page.locator('[data-participant-id="admitted-participant"]').is_visible()
    assert authorize_entry.await_count == 3
    assert [call.args[0] for call in callback.await_args_list] == ['requesting_entry', 'joined']
    await page.close()
    print('PASS admission race: one request, passive admission, fresh authorization', flush=True)


async def prejoin_frame_case(browser):
    page = await browser.new_page()
    html = """<body data-clicks="0"><iframe srcdoc="<body>Preparing</body>"></iframe>
        <button onclick="document.body.dataset.clicks++;
            document.body.setAttribute('data-participant-id','synthetic'); this.remove()">Join now</button></body>"""
    await page.route('**/*', lambda route: route.fulfill(status=200, content_type='text/html', body=html))
    original = providers.observe
    removed = False

    async def replace_prejoin_frame(page, provider, *args, **options):
        nonlocal removed
        if not removed:
            await page.wait_for_load_state('load')
            frame = page.frames[1]
            await page.evaluate('document.querySelector("iframe").remove()')
            removed = True
            await frame.locator('button').all()
        return await original(page, provider, *args, **options)

    authorize = AsyncMock()
    callback = AsyncMock()
    with patch.object(providers, 'observe', replace_prejoin_frame):
        await providers.prepare_and_join(page, {
            'provider': 'meet', 'meeting_url': 'https://meet.google.com/abc-defg-hij',
            'display_name': 'Synthetic test', 'admission_timeout_seconds': 10,
        }, callback, lambda: False, authenticated_google=True, authorize_entry=authorize)
    assert removed and await page.locator('body').get_attribute('data-clicks') == '1'
    assert authorize.await_count == 3
    assert [call.args[0] for call in callback.await_args_list] == ['requesting_entry', 'joined']
    await page.close()
    print('PASS detached prejoin frame: one authorized join', flush=True)


async def icon_cases(browser):
    for label in ('Join now', 'Ask to join'):
        page = await browser.new_page()
        await page.set_content(f'''<button onclick="document.body.dataset.clicked='yes'">
            <i>exclamation</i><span>{label}</span><i>arrow_drop_down</i></button>
            <button>{label} in settings</button>''')
        assert await providers.click_named_button(page, [label])
        assert await page.locator('body').get_attribute('data-clicked') == 'yes'
        await page.close()
        print(f'PASS icon label: {label}', flush=True)
    for html in (
        '<button><i>exclamation</i><span hidden>Join now</span></button>',
        '<button><i>exclamation</i><span>Join now</span></button>' * 2,
    ):
        page = await browser.new_page()
        await page.set_content(html)
        assert not await providers.click_named_button(page, ['Join now'])
        await page.close()
    print('PASS icon label: hidden and ambiguous controls are not clicked', flush=True)


async def main():
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(headless=True)
        try:
            for tag in ('button', 'div role="button" tabindex="0"'):
                for label in ('Join now', 'Ask to join'):
                    page = await browser.new_page()
                    closing = tag.split()[0]
                    html = f'''<html><body>Ready to join?
                        <button hidden>{label}</button><button disabled>{label}</button>
                        <{tag} onclick="document.querySelector('main').setAttribute('data-participant-id', 'synthetic-peer'); this.remove();">
                            <span>{label}</span></{closing}><main>In the call</main></body></html>'''
                    await page.route('**/*', lambda route: route.fulfill(status=200, content_type='text/html', body=html))
                    callback = AsyncMock()
                    await providers.prepare_and_join(page, {
                        'provider': 'meet', 'meeting_url': 'https://meet.google.com/abc-defg-hij',
                        'display_name': 'Synthetic test', 'admission_timeout_seconds': 8,
                    }, callback, lambda: False, authenticated_google=True)
                    assert [call.args[0] for call in callback.await_args_list] == ['requesting_entry', 'joined']
                    assert await page.locator('[data-participant-id="synthetic-peer"]').is_visible()
                    await page.close()
                    print(f'PASS {closing}: {label}', flush=True)
            await captcha_cases(browser)
            await active_call_case(browser)
            await admission_gate_cases(browser)
            await admission_race_case(browser)
            await prejoin_frame_case(browser)
            await icon_cases(browser)
        finally:
            await browser.close()


if __name__ == '__main__':
    asyncio.run(main())
