let { spawn } = require('node:child_process');
let { readFileSync, mkdtempSync, rmSync } = require('node:fs');
let assert = require('node:assert/strict');
let { tmpdir } = require('node:os');
let { join } = require('node:path');
let profile = mkdtempSync(join(tmpdir(), 'chatgpt-folders-test-'));
let browser = spawn(
    'google-chrome',
    [
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-extensions',
        '--user-data-dir=' + profile,
        '--remote-debugging-pipe'
    ],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] }
);
let requests = new Map(),
    sequence = 0,
    buffer = '';
browser.stderr.resume();
browser.stdio[4].setEncoding('utf8');
browser.stdio[4].on('data', chunk => {
    buffer += chunk;
    for (let end = buffer.indexOf('\0'); end >= 0; end = buffer.indexOf('\0')) {
        let message = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        let request = requests.get(message.id);
        if (!request) continue;
        requests.delete(message.id);
        clearTimeout(request.timer);
        message.error ? request.reject(Error(message.error.message)) : request.resolve(message.result);
    }
});
function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
        let id = ++sequence;
        let timer = setTimeout(() => {
            requests.delete(id);
            reject(Error('Timed out: ' + method));
        }, 15000);
        requests.set(id, { resolve, reject, timer });
        browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
}
(async () => {
    try {
        await send('Browser.getVersion');
        let source = readFileSync(join(__dirname, '../script.js'), 'utf8');
        source = source.slice(0, source.lastIndexOf('\n(async () => {'));
        let style = readFileSync(join(__dirname, '../style.css'), 'utf8');
        let fixtures = {
            legacy: '<div id="sidebar"><div id="native"><a class="group __menu-item" href="/g/g-p-example/project">Project</a></div></div>',
            current:
                '<div id="app-shell-sidebar"><div class="sidebar-navigation"><nav role="navigation"><div id="header">Search</div><div id="native">Chats</div></nav></div></div>'
        };
        for (let [name, html] of Object.entries(fixtures)) {
            let { targetId } = await send('Target.createTarget', { url: 'about:blank' });
            let { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
            let { frameTree } = await send('Page.getFrameTree', {}, sessionId);
            await send(
                'Page.setDocumentContent',
                {
                    frameId: frameTree.frame.id,
                    html:
                        '<style>' +
                        style +
                        '</style><div id="root">' +
                        html +
                        '<div class="FullHeightPageSurfaceLayout-example" style="background:black">' +
                        '<main style="background:black">Content</main></div></div>'
                },
                sessionId
            );
            let expression = `(async () => {
                let window = {location: {host: 'chatgpt.com', href: 'https://chatgpt.com/'}};
                ${source}
                Object.defineProperty(globalThis, 'localStorage', {value: {getItem: () => null, setItem: () => {}}});
                chrome.runtime = {getURL: () => 'about:blank'};
                globalThis.fetch = async url => new Response(JSON.stringify(
                    url.includes('/api/auth/session') ? {accessToken: 'test-session'} : {
                        items: [{
                            gizmo: {gizmo: {short_url: 'g-p-example', display: {name: 'Example <safe>'}}},
                            conversations: {items: [{}, {}]}
                        }],
                        cursor: null
                    }
                ));
                let extension = new Extension();
                extension.projects = [{
                    id: 'g-p-example', name: 'Example <safe>', url: 'https://chatgpt.com/g/g-p-example/project',
                    level: 0, count: 2, icon: 'folder', type: 'project', done: false
                }];
                extension.sleep = async () => {throw Error('No matching sidebar target')};
                await extension.injectProjects();
                await extension.init();
                document.body.className = 'native-theme';
                document.querySelector('#root').className = 'native-app';
                document.documentElement.removeAttribute('style');
                return {
                    pseudoContent: getComputedStyle(document.body, '::before').content,
                    background: getComputedStyle(document.body, '::before').backgroundImage,
                    rootClass: document.querySelector('#root').className,
                    mainBackground: getComputedStyle(document.querySelector('main')).backgroundColor,
                    surfaceBackground: getComputedStyle(document.querySelector('[class*=FullHeightPageSurfaceLayout]')).backgroundColor,
                    count: document.querySelectorAll('.projects-container').length,
                    next: document.querySelector('.projects-container').nextElementSibling.id,
                    header: document.querySelector('#header')?.textContent,
                    text: document.querySelector('.projects-container__list-link-name').textContent,
                    scripts: document.querySelectorAll('.projects-container script').length
                };
            })()`;
            let result = await send(
                'Runtime.evaluate',
                { expression, awaitPromise: true, returnByValue: true },
                sessionId
            );
            if (result.exceptionDetails) throw Error(name + ': ' + result.exceptionDetails.exception?.description);
            assert.equal(
                result.result.value.pseudoContent,
                '""',
                'background styling must survive native body and root class replacement'
            );
            assert.equal(result.result.value.background, 'url("about:blank")');
            assert.equal(result.result.value.rootClass, 'native-app');
            assert.equal(result.result.value.mainBackground, 'rgba(0, 0, 0, 0)');
            assert.equal(result.result.value.surfaceBackground, 'rgba(0, 0, 0, 0)');
            assert.equal(result.result.value.count, 1);
            assert.equal(result.result.value.next, 'native');
            assert.equal(result.result.value.text, 'Example <safe>');
            assert.equal(result.result.value.scripts, 0);
            if (name === 'current') assert.equal(result.result.value.header, 'Search');
            console.log(name + ': folder list injected, native content preserved, names escaped');
            await send('Target.closeTarget', { targetId });
        }
    } finally {
        try {
            await send('Browser.close');
        } catch {}
        await new Promise(resolve => (browser.exitCode !== null ? resolve() : browser.once('exit', resolve)));
        rmSync(profile, { recursive: true, force: true });
    }
})().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
