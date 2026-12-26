let assert = require('node:assert/strict');
let { readFileSync } = require('node:fs');
let { test } = require('node:test');
let { runInNewContext } = require('node:vm');

let source = readFileSync(`${__dirname}/script.js`, 'utf8');

function createExtension(context = {}) {
    return runInNewContext(`${source.slice(0, source.lastIndexOf('\n(async () => {'))}\nnew Extension()`, {
        document: { documentElement: { outerHTML: '<html><body></body></html>' } },
        URL,
        window: { location: { host: 'chatgpt.com', href: 'https://chatgpt.com/' } },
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

test('keeps repeated headings under their own parents and sorts completed and unsorted projects last', async () => {
    let names = ['A - Done', 'Ungeordnet', 'B - Sub - 1', 'A - Sub - 10', 'A - Sub - 2', 'Erledigt'];
    let extension = createExtension({
        fetch: async () =>
            Response.json({
                items: names.map((name, index) => ({
                    gizmo: { gizmo: { short_url: 'g-p-' + index, display: { name } } },
                    conversations: { items: [] }
                })),
                cursor: null
            })
    });

    await extension.fetchProjects();

    assert.deepEqual(
        Array.from(extension.projects, project => project.name),
        ['A', 'Sub', '2', '10', 'B', 'Sub', '1', 'Ungeordnet', 'A', 'Done', 'Erledigt']
    );
    assert.equal(extension.projects[8].icon, '✅');
    assert.equal(extension.projects[10].icon, '✅');
});

test('preserves project IDs and counts across encoded project and conversation cursors', async () => {
    let id = 'g-p-12345678-1234-1234-1234-123456789abc';
    let pages = [
        {
            items: [
                {
                    gizmo: { gizmo: { id, short_url: id + '-my-project', display: { name: 'A' } } },
                    conversations: { items: Array(10).fill({}), cursor: 'more+chats=' }
                }
            ],
            cursor: 'more+projects='
        },
        {
            items: [
                {
                    gizmo: { gizmo: { id: 'g-p-second', short_url: null, display: { name: 'B' } } },
                    conversations: { items: [] }
                }
            ]
        }
    ];
    let extension = createExtension({
        localStorage: { setItem() {} },
        document: { querySelector: () => null },
        console: {
            error: (message, error) => {
                throw error;
            }
        },
        fetch: async url => {
            if (url.includes('/conversations?')) {
                assert.ok(url.includes('/' + id + '/conversations?'));
                assert.ok(url.includes('cursor=more%2Bchats%3D'));
                return Response.json({ items: [{}], cursor: null });
            }
            if (pages.length === 1) assert.ok(url.includes('cursor=more%2Bprojects%3D'));
            return Response.json(pages.shift());
        }
    });

    await extension.refreshProjects();

    assert.equal(extension.projects[0].id, id);
    assert.equal(extension.projects[0].count, 11);
    assert.equal(extension.projects[1].url, 'https://chatgpt.com/g/g-p-second/project');
});

test('does not replace the last complete list on a failed refresh', async () => {
    let extension = createExtension({ fetch: async () => new Response('', { status: 503 }) });
    extension.projects = [{ name: 'Cached' }];

    await assert.rejects(extension.fetchProjects(), /503/);
    assert.equal(extension.projects[0].name, 'Cached');
});

test('keeps folders usable if a later page of conversations is unavailable', async () => {
    let errors = [];
    let extension = createExtension({
        console: { error: (message, error) => errors.push(error.message) },
        localStorage: { setItem() {} },
        document: { querySelector: () => null },
        fetch: async url => {
            if (url.includes('/conversations?')) {
                return new Response('', { status: 503 });
            }
            return Response.json({
                items: [
                    {
                        gizmo: { gizmo: { id: 'g-p-first', display: { name: 'First' } } },
                        conversations: { items: [{}], cursor: 'next' }
                    }
                ]
            });
        }
    });
    await extension.refreshProjects();
    assert.match(errors[0], /503/);
    assert.equal(extension.projects[0].name, 'First');
    assert.equal(extension.projects[0].count, '1+');
    assert.equal(extension.refreshing, false);
});

test('discards a damaged cache and reuses a valid one', () => {
    let storage = new Map([['projects', '{']]);
    let extension = createExtension({
        localStorage: {
            getItem: key => storage.get(key),
            removeItem: key => storage.delete(key),
            setItem: (key, value) => storage.set(key, value)
        }
    });
    extension.loadProjectsFromCache();
    assert.equal(storage.has('projects'), false);
    extension.projects = [{ name: 'Cached' }];
    extension.storeProjectsInCache();
    extension.projects = [];
    extension.loadProjectsFromCache();
    assert.equal(extension.projects[0].name, 'Cached');
});
