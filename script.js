class Extension {
    static SCROLL = '[data-app-action-sidebar-scroll], .group\\/scrollport';
    static PROJECT_SECTION = '[data-app-action-sidebar-section-heading="Projects"]';
    static HEADER = '[data-app-shell-page-header], #page-header';
    static TOOLBAR = '[data-app-shell-header-toolbar]';
    static PROJECT_LABEL = 'data-app-action-sidebar-project-label';

    constructor() {
        this.projects = [];
        this.conversationProjects = new Map();
        this.access_token = null;
        this.refreshing = false;
    }

    // escape API-derived values before they are interpolated into HTML strings
    // (insertAdjacentHTML / innerHTML), preventing DOM XSS via project/conversation names
    escapeHtml(value) {
        return String(value === null || value === undefined ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    async init() {
        // get access token
        await this.getAccessToken();

        // check activation
        if (!this.extensionShouldBeActive()) {
            return;
        }

        // inject images
        let runtime = typeof browser !== 'undefined' && browser.runtime ? browser.runtime : chrome.runtime;
        let $style = document.createElement('style');
        $style.textContent = `:root { --extension-bg-image: url("${runtime.getURL('bg.gif')}"); }`;
        document.head.append($style);

        this.loadProjectsFromCache();
        if (this.projects.length) {
            this.injectProjects();
        }
        this.setupScrollObserver();

        let lastUrl = window.location.href;
        let lastTitle = document.title;
        let refreshAt = null;
        new MutationObserver(records => {
            for (let { target: $row } of records) {
                if ($row.dataset.sidebarProjectMode === 'chatgpt') {
                    this.updateProjectName(
                        $row.dataset.appActionSidebarProjectId,
                        $row.getAttribute(Extension.PROJECT_LABEL)
                    );
                    refreshAt = Date.now() + 1000;
                }
            }
        }).observe(document.body, { subtree: true, attributes: true, attributeFilter: [Extension.PROJECT_LABEL] });

        setInterval(async () => {
            let urlChanged = lastUrl !== window.location.href;
            let titleChanged = lastTitle !== document.title;
            if (urlChanged || titleChanged) {
                lastUrl = window.location.href;
                lastTitle = document.title;
                refreshAt = Date.now() + 1000;
                this.updateActiveStates();
                if (titleChanged && !urlChanged) {
                    this.updateProjectName(
                        this.activeProject?.id,
                        document.querySelector('a[href="#edit-title"]')?.innerText
                    );
                }
            }
            if (
                !this.$container?.isConnected ||
                !this.$sidebar?.isConnected ||
                (!this.$sidebar.matches(Extension.PROJECT_SECTION) && document.querySelector(Extension.PROJECT_SECTION))
            ) {
                this.injectProjects();
            }
            if (
                urlChanged ||
                titleChanged ||
                !this.$title?.isConnected ||
                (!this.$title.closest(Extension.TOOLBAR) && document.querySelector(Extension.TOOLBAR))
            ) {
                this.insertTitleToTop();
            }
            if (!this.refreshing && refreshAt !== null && Date.now() >= refreshAt) {
                refreshAt = null;
                await this.refreshProjects();
            }
        }, 500);

        await this.refreshProjects();
    }

    async refreshProjects() {
        this.refreshing = true;
        try {
            let remaining = await this.fetchProjects();
            this.injectProjects();
            this.storeProjectsInCache();
            for (let [project, conversations] of remaining) {
                let count = conversations.items.length;
                while (conversations.cursor) {
                    conversations = await this.fetchPage(
                        encodeURIComponent(project.id) + '/conversations?limit=50&owned_only=false',
                        conversations.cursor
                    );
                    count += conversations.items.length;
                    this.indexConversations(project, conversations.items);
                }
                project.count = count;
                let $count = this.$container?.querySelector(
                    `[data-id="${CSS.escape(project.id)}"] .projects-container__list-link-count`
                );
                if ($count) $count.textContent = '(' + count + ')';
            }
            if (remaining.size) {
                this.storeProjectsInCache();
                this.updateActiveStates();
                this.insertTitleToTop();
            }
        } catch (error) {
            console.error('ChatGPT folders:', error);
        } finally {
            this.refreshing = false;
        }
    }

    async getAccessToken() {
        let response = await fetch('/api/auth/session', { credentials: 'same-origin', cache: 'no-store' });
        if (!response.ok) {
            throw new Error(`Session request failed (${response.status}).`);
        }
        let session = await response.json();
        this.access_token = session.accessToken ?? null;
    }

    extensionShouldBeActive() {
        return !(window.location.host.indexOf('chatgpt.com') === -1 || this.access_token === null);
    }

    loadProjectsFromCache() {
        try {
            let cached = JSON.parse(localStorage.getItem('projects'));
            if (Array.isArray(cached)) {
                this.projects = cached;
            }
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            localStorage.removeItem('projects');
        }
    }

    storeProjectsInCache() {
        localStorage.setItem('projects', JSON.stringify(this.projects));
    }

    async fetchPage(path, cursor) {
        let url = '/backend-api/gizmos/' + path;
        if (cursor) {
            url += '&cursor=' + encodeURIComponent(cursor);
        }
        let response = await fetch(url, {
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { Authorization: 'Bearer ' + this.access_token }
        });
        if (!response.ok) {
            throw new Error(`Project request failed (${response.status}).`);
        }
        return response.json();
    }

    indexConversations(project, conversations) {
        for (let conversation of conversations) {
            if (conversation.id) this.conversationProjects.set(conversation.id, project);
        }
    }

    async fetchProjects() {
        let projects = [];
        let conversations = new Map();
        let cursor = null;
        do {
            let page = await this.fetchPage('snorlax/sidebar?conversations_per_gizmo=10&owned_only=false', cursor);
            for (let item of page.items) {
                if (!item?.gizmo?.gizmo || !item.conversations) continue;
                let { id, short_url: shortUrl, display } = item.gizmo.gizmo;
                let name = display.name;
                id ??= shortUrl.split('-').slice(0, 3).join('-');
                let { items, cursor: next } = item.conversations;
                let done = /done|erledigt/i.test(name);
                let project = {
                    id,
                    name,
                    url: 'https://chatgpt.com/g/' + encodeURIComponent(shortUrl || id) + '/project',
                    level: name.split(' - ').length - 1,
                    count: next ? items.length + '+' : items.length,
                    icon: done ? '✅' : '📁',
                    type: 'project',
                    done
                };
                projects.push(project);
                conversations.set(project, item.conversations);
            }
            cursor = page.cursor;
        } while (cursor);
        this.conversationProjects.clear();
        for (let [project, page] of conversations) {
            this.indexConversations(project, page.items);
            if (!page.cursor) conversations.delete(project);
        }
        projects.sort((a, b) => {
            if (a.done !== b.done) return a.done ? 1 : -1;
            let unsortedA = /ungeordnet/i.test(a.name);
            let unsortedB = /ungeordnet/i.test(b.name);
            if (unsortedA !== unsortedB) return unsortedA ? 1 : -1;
            return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
        });
        let rows = [];
        let previous = [];
        for (let project of projects) {
            let path = project.name.split(' - ');
            project.fullName = project.name;
            project.name = path.pop();
            let shared = 0;
            while (shared < path.length && previous[shared] === path[shared]) {
                shared++;
            }
            for (let level = shared; level < path.length; level++) {
                rows.push({
                    id: null,
                    name: path[level],
                    url: '#',
                    level,
                    count: 0,
                    icon: project.done ? '✅' : '📦',
                    type: 'heading',
                    done: project.done
                });
            }
            rows.push(project);
            previous = path;
        }
        this.projects = rows;
        return conversations;
    }

    injectProjects() {
        let $scroll = document.querySelector(Extension.SCROLL);
        let $anchor =
            document.querySelector(Extension.PROJECT_SECTION) ??
            $scroll?.querySelector('[data-app-action-sidebar-section]') ??
            document.querySelector('#app-shell-sidebar .sidebar-navigation nav[role="navigation"] > div:last-child') ??
            document.querySelector('.group.__menu-item[href$="/project"]')?.closest('div');
        this.$sidebar = $anchor ?? $scroll;
        if (!this.$sidebar) {
            return;
        }

        this.$container?.remove();
        this.$container = document.createElement('div');
        this.$container.className = 'projects-container';
        let $list = document.createElement('ul');
        $list.className = 'projects-container__list';
        this.$container.append($list);
        for (let project of this.projects) {
            $list.insertAdjacentHTML(
                'beforeend',
                `
                    <li
                        class="
                            projects-container__list-item
                            projects-container__list-item--${this.escapeHtml(project.type)}
                            projects-container__list-item--level-${this.escapeHtml(project.level)}
                            ${project.done === true ? 'projects-container__list-item--done' : ''}
                        "
                        style="--project-level: ${Number(project.level)}"
                        ${project.id !== null ? 'data-id="' + this.escapeHtml(project.id) + '"' : ''}
                    >
                        <a
                            class="projects-container__list-link"
                            href="${this.escapeHtml(project.url)}"
                            title="${this.escapeHtml(project.name)}"
                        >
                            <span class="projects-container__list-link-icon">${this.escapeHtml(project.icon)}</span>
                            <span class="projects-container__list-link-name">${this.escapeHtml(project.name)}</span>
                            ${project.type === 'project' ? '<span class="projects-container__list-link-count">(' + this.escapeHtml(project.count) + ')</span>' : ''}
                        </a>
                    </li>
                `
            );
        }
        ($anchor?.parentNode ?? $scroll).insertBefore(this.$container, $anchor ?? null);
        this.updateActiveStates();
        this.restoreScrollPosition();
        this.insertTitleToTop();
    }

    updateActiveStates() {
        let [, route, slug] = new URL(window.location.href).pathname.split('/');
        this.activeProject = route === 'c' ? this.conversationProjects.get(slug) : undefined;
        if (route === 'g') {
            this.activeProject = this.projects.find(
                project => project.id && (slug === project.id || slug?.startsWith(project.id + '-'))
            );
        }
        this.$container?.querySelectorAll('[data-id]').forEach($item => {
            $item.classList.toggle(
                'projects-container__list-item--active',
                $item.dataset.id === this.activeProject?.id
            );
        });
    }

    updateProjectName(id, name) {
        if (!id || !name) return;
        let $item = this.$container?.querySelector(`[data-id="${CSS.escape(id)}"]`);
        if (!$item) return;
        let leaf = name.split(' - ').pop();
        $item.querySelector('.projects-container__list-link-name').textContent = leaf;
        $item.querySelector('a').title = leaf;
    }

    setupScrollObserver() {
        document.addEventListener(
            'scroll',
            event => {
                if (event.target === this.$scroll) {
                    localStorage.setItem('scrollPos', this.$scroll.scrollTop);
                }
            },
            true
        );
    }

    restoreScrollPosition() {
        this.$scroll = this.$container.closest(Extension.SCROLL) ?? document.querySelector(Extension.SCROLL);
        let scrollPosition = localStorage.getItem('scrollPos');
        if (this.$scroll && scrollPosition !== null) {
            this.$scroll.scrollTop = Number(scrollPosition);
        }
    }

    insertTitleToTop() {
        this.$title?.remove();
        if (!new URL(window.location.href).pathname.includes('/c/')) return;
        let $header =
            document.querySelector(Extension.TOOLBAR) ??
            document.querySelector(Extension.HEADER) ??
            document.querySelector('[data-app-shell-main-titlebar]');
        let title = document.title.replace(/^ChatGPT(?:\s*[-|–]\s*|$)|\s*[-|–]\s*ChatGPT$/g, '').trim();
        if (!$header || !title) return;

        this.$title = document.createElement('div');
        this.$title.className = 'flex items-center font-bold header-title';
        this.$title.append('💬 ');
        if (this.activeProject) {
            let $link = document.createElement('a');
            $link.href = this.activeProject.url;
            $link.textContent = this.activeProject.fullName ?? this.activeProject.name;
            let prefix = $link.textContent + ' - ';
            if (title.startsWith(prefix)) {
                title = title.slice(prefix.length);
            }
            this.$title.append($link, ' - ');
        }
        let $name = document.createElement('span');
        $name.textContent = title;
        this.$title.append($name, ' 💬');
        $header.insertBefore(this.$title, $header.querySelector(':scope > .flex.items-center:last-child'));
    }
}

(async () => {
    let e = new Extension();
    e.init().catch(error => console.error('ChatGPT folders:', error));
})();
