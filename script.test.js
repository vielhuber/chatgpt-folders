let assert = require('node:assert/strict');
let { readFileSync } = require('node:fs');
let { test } = require('node:test');
let { runInNewContext } = require('node:vm');

let source = readFileSync(`${__dirname}/script.js`, 'utf8');

function createExtension(context = {}) {
    return runInNewContext(`${source.slice(0, source.lastIndexOf('\n(async () => {'))}\nnew Extension()`, {
        document: { documentElement: { outerHTML: '<html><body></body></html>' } },
        window: { location: { host: 'chatgpt.com' } },
        ...context
    });
}

test('reads the authenticated session when the token is absent from the page HTML', async () => {
    let requests = [];
    let extension = createExtension({
        fetch: async (url, options) => {
            requests.push({ url, options });
            return new Response(JSON.stringify({ accessToken: 'session-token-for-test' }));
        }
    });

    await extension.getAccessToken();

    assert.equal(extension.access_token, 'session-token-for-test');
    assert.equal(extension.extensionShouldBeActive(), true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/auth/session');
    assert.equal(requests[0].options.credentials, 'same-origin');
});

test('does not activate for a signed-out session', async () => {
    let extension = createExtension({ fetch: async () => new Response('{}') });

    await extension.getAccessToken();

    assert.equal(extension.access_token, null);
    assert.equal(extension.extensionShouldBeActive(), false);
});

test('waits for authentication before deciding whether to activate', async () => {
    let extension = createExtension();
    let authenticatedAtActivation = false;
    extension.getAccessToken = async () => {
        await Promise.resolve();
        extension.access_token = 'session-token-for-test';
    };
    extension.extensionShouldBeActive = () => {
        authenticatedAtActivation = extension.access_token !== null;
        return false;
    };

    await extension.init();

    assert.equal(authenticatedAtActivation, true);
});

test('reports an unsuccessful session request without exposing the response body', async () => {
    let extension = createExtension({ fetch: async () => new Response('Unavailable', { status: 503 }) });

    await assert.rejects(extension.getAccessToken(), /503/);
});

test('loads projects with the page session and preserves folder hierarchy', async () => {
    let requests = [];
    let extension = createExtension({
        fetch: async (url, options) => {
            requests.push({ url, options });
            return new Response(
                JSON.stringify({
                    items: [
                        {
                            gizmo: { gizmo: { short_url: 'g-p-example', display: { name: 'Example - Subproject' } } },
                            conversations: { items: [{}, {}] }
                        }
                    ],
                    cursor: null
                })
            );
        }
    });
    extension.access_token = 'session-token-for-test';

    await extension.fetchProjects();

    assert.equal(requests.length, 1);
    assert.equal(requests[0].options.credentials, 'same-origin');
    assert.equal(requests[0].options.headers.Authorization, 'Bearer session-token-for-test');
    assert.equal(extension.projects.length, 2);
    assert.equal(extension.projects[0].type, 'heading');
    assert.equal(extension.projects[0].name, 'Example');
    assert.equal(extension.projects[1].name, 'Subproject');
    assert.equal(extension.projects[1].count, 2);
});

test('reports a rejected project request with its HTTP status', async () => {
    let extension = createExtension({ fetch: async () => new Response('Forbidden', { status: 403 }) });

    await assert.rejects(extension.fetchProjects(), /403/);
});
