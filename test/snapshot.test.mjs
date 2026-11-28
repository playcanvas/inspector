import {
    Asset, AssetRegistry, EventHandler, GraphNode, Mesh, MeshInstance, NullGraphicsDevice, PIXELFORMAT_DEPTH, PIXELFORMAT_RGBA8, RenderTarget, Shader,
    StandardMaterial, Texture
} from 'playcanvas';

import { expect } from 'chai';

import { assetSnapshot } from '../src/asset-view.js';
import { Inspector } from '../src/inspector.js';
import { bufferOwners, memorySnapshot } from '../src/memory-view.js';
import { meshSnapshot, surveyMeshes } from '../src/mesh-view.js';
import { renderTargetSnapshot } from '../src/render-target-view.js';
import { shaderSnapshot } from '../src/shader-view.js';
import { SnapshotPanel, createSnapshotList } from '../src/snapshot-view.js';
import { TreemapView } from '../src/treemap-view.js';
import { jsdomSetup, jsdomTeardown } from './jsdom.mjs';

/**
 * @param {object[]} items - What the snapshot measured.
 * @param {number} [number] - Its number.
 * @returns {any} A snapshot as the treemap draws it.
 */
function snapshot(items, number = 1) {
    return { number, time: 0, total: items.reduce((sum, item) => sum + item.size, 0), items, note: '' };
}

/**
 * Gives every element a layout box, as jsdom lays nothing out.
 *
 * @param {Window} view - The window.
 */
function giveLayout(view) {
    for (const name of ['clientWidth', 'offsetWidth']) {
        Object.defineProperty(view.HTMLElement.prototype, name, { configurable: true, get: () => 800 });
    }
    for (const name of ['clientHeight', 'offsetHeight']) {
        Object.defineProperty(view.HTMLElement.prototype, name, { configurable: true, get: () => 600 });
    }
}

describe('Snapshot measures', function () {
    let device;

    beforeEach(function () {
        jsdomSetup();
        device = new NullGraphicsDevice(document.createElement('canvas'));
    });

    afterEach(function () {
        device.destroy();
        jsdomTeardown();
    });

    it('measures every texture and buffer on the device, by kind', function () {
        const mesh = new Mesh(device);
        mesh.setPositions([0, 0, 0, 1, 0, 0, 0, 1, 0]);
        mesh.setIndices([0, 1, 2]);
        mesh.update();
        const color = new Texture(device, { name: 'scene', width: 8, height: 8, format: PIXELFORMAT_RGBA8, mipmaps: false });
        const albedo = new Texture(device, { name: 'albedo', width: 4, height: 4, format: PIXELFORMAT_RGBA8, mipmaps: false });
        device.textures.add(color).add(albedo);
        device.targets.add(new RenderTarget({ name: 'scene', colorBuffer: color, depth: false }));
        const node = new GraphNode('wall');
        const app = /** @type {any} */ ({ graphicsDevice: device, root: null, scene: { layers: { layerList: [{ name: 'World', meshInstances: [new MeshInstance(mesh, new StandardMaterial(), node)] }] } } });

        const { items, measure } = memorySnapshot(device, bufferOwners(app));
        expect(measure).to.match(/GPU memory/);
        const byName = name => items.find(item => item.name === name);
        expect(byName('scene')).to.include({ size: 256 });
        expect(byName('scene').group).to.deep.equal(['Textures', 'render target attachments']);
        expect(byName('albedo').group).to.deep.equal(['Textures', 'other textures']);
        const geometry = items.filter(item => item.name === 'wall');
        expect(geometry.map(item => item.group[0])).to.have.members(['Vertex buffers', 'Index buffers']);
        expect(geometry.find(item => item.group[0] === 'Vertex buffers').size).to.equal(mesh.vertexBuffer.numBytes);
        // keys stay the same from one snapshot to the next
        expect(memorySnapshot(device, bufferOwners(app)).items.map(item => item.key)).to.deep.equal(items.map(item => item.key));
        mesh.destroy();
    });

    it('measures the attachments of render targets once, estimating what has no texture', function () {
        const color = new Texture(device, { name: 'hdr', width: 16, height: 16, format: PIXELFORMAT_RGBA8, mipmaps: false });
        const depth = new Texture(device, { name: 'depth', width: 16, height: 16, format: PIXELFORMAT_DEPTH, mipmaps: false });
        const scene = new RenderTarget({ name: 'scene', colorBuffer: color, depthBuffer: depth, samples: 4 });
        // a second pass drawing into the same depth buffer
        const overlay = new RenderTarget({ name: 'overlay', depthBuffer: depth });
        device.targets.add(scene).add(overlay);

        const { items, note } = renderTargetSnapshot(device);
        const groups = [...new Set(items.map(item => item.group[0]))];
        expect(groups[0]).to.match(/^Backbuffer /);
        expect(groups).to.include('scene 16×16');
        const scenes = items.filter(item => item.group[0] === 'scene 16×16');
        expect(scenes.map(item => item.name)).to.deep.equal(['color', 'color multisampled', 'depth', 'depth multisampled']);
        expect(scenes[0].size).to.equal(color.gpuSize);
        expect(scenes[1].size).to.equal(16 * 16 * 4 * 4);
        expect(scenes[1].info).to.match(/^estimated/);
        // the depth buffer is counted under the first target only
        expect(items.filter(item => item.key === `texture${depth.id}`)).to.have.length(1);
        expect(note).to.match(/1 attachment shared/);
    });

    it('measures shader sources in a group per family', function () {
        const forward = new Shader(device, { name: 'standard-forward-proc', vshader: 'abcd', fshader: 'ef' });
        const shadow = new Shader(device, { name: 'standard-shadow-proc', vshader: 'abc', fshader: 'd' });
        const sort = new Shader(device, { name: 'sort', vshader: 'a', fshader: 'b' });

        const { items } = shaderSnapshot(device);
        expect(items.map(item => [item.group[0], item.name, item.size])).to.deep.equal([
            ['standard', `standard-forward-proc #${forward.id}`, 6],
            ['standard', `standard-shadow-proc #${shadow.id}`, 4],
            ['sort', `sort #${sort.id}`, 2]
        ]);
        expect(items[0].info).to.match(/vertex 1 line, fragment 1 line/);
    });

    it('measures meshes in a group per asset, and per way found for the rest', function () {
        const build = (count) => {
            const mesh = new Mesh(device);
            const positions = [];
            for (let i = 0; i < count; i++) positions.push(i, 0, 0);
            mesh.setPositions(positions);
            mesh.update();
            return mesh;
        };
        const drawn = build(3);
        const held = build(6);
        const assets = new AssetRegistry(null);
        const robot = new Asset('robot', 'render', null);
        robot.loaded = true;
        /** @type {any} */ (robot)._resources = [{ meshes: [held] }];
        assets.add(robot);
        const app = /** @type {any} */ ({
            graphicsDevice: device,
            root: null,
            assets,
            scene: { layers: { layerList: [{ name: 'World', meshInstances: [new MeshInstance(drawn, new StandardMaterial(), new GraphNode('box'))] }] } }
        });

        const { items } = meshSnapshot(surveyMeshes(app), assets);
        expect(items.map(item => [item.group[0], item.size])).to.deep.equal([
            ['Layer "World"', drawn.vertexBuffer.numBytes],
            ['Asset "robot"', held.vertexBuffer.numBytes]
        ]);
        drawn.destroy();
        held.destroy();
    });

    it('measures asset files by type, from the project or the download', function () {
        const assets = new AssetRegistry(null);
        const sized = new Asset('hero', 'texture', { url: 'hero.png', size: 1000 });
        const downloaded = new Asset('level', 'json', { url: 'level.json' });
        const unknown = new Asset('theme', 'audio', { url: 'theme.mp3' });
        const made = new Asset('atlas', 'sprite', null);
        assets.add(sized);
        assets.add(downloaded);
        assets.add(unknown);
        assets.add(made);
        // the browser's record of the downloads
        const performance = globalThis.performance;
        Object.defineProperty(globalThis, 'performance', {
            configurable: true,
            value: { getEntriesByType: () => [{ name: 'http://localhost:3210/level.json', decodedBodySize: 250 }] }
        });
        try {
            const { items, note } = assetSnapshot(assets);
            expect(items.map(item => [item.group[0], item.name, item.size])).to.deep.equal([['texture', 'hero', 1000], ['json', 'level', 250]]);
            expect(items[1].info).to.match(/size of the download/);
            expect(note).to.match(/^1 asset file is left out/);
        } finally {
            Object.defineProperty(globalThis, 'performance', { configurable: true, value: performance });
        }
    });
});

describe('Snapshot panel', function () {
    beforeEach(function () {
        jsdomSetup();
    });

    afterEach(function () {
        jsdomTeardown();
    });

    /**
     * @param {SnapshotPanel} panel - The panel.
     * @returns {Record<string, HTMLButtonElement>} Its buttons, by text.
     */
    const buttons = panel => Object.fromEntries([...panel.el.querySelectorAll('button')].map(b => [b.textContent, b]));

    it('offers only Capture until there are snapshots, and Compare for exactly two ticked', function () {
        let size = 100;
        const shown = [];
        const panel = new SnapshotPanel(createSnapshotList(), 'Memory', () => ({ measure: 'GPU memory', items: [{ key: 'a', group: ['A'], name: 'a', size }] }), data => shown.push(data));
        // a checkbox reports a change only while it is in a document
        document.body.appendChild(panel.el);
        const b = buttons(panel);
        expect(Object.keys(b)).to.deep.equal(['Capture', 'Compare', 'Delete', 'Delete all']);
        expect([b.Capture.disabled, b.Compare.disabled, b.Delete.disabled, b['Delete all'].disabled]).to.deep.equal([false, true, true, true]);

        b.Capture.click();
        size = 150;
        b.Capture.click();
        expect(b['Delete all'].disabled).to.be.false;
        const rows = [...panel.el.querySelectorAll('.pci-lrow')];
        expect(rows).to.have.length(2);
        // the later snapshot shows its change since the earlier one
        expect(rows[1].textContent).to.include('+50 B');

        const ticks = /** @type {HTMLInputElement[]} */ ([...panel.el.querySelectorAll('input[type=checkbox]')]);
        ticks[0].click();
        expect([b.Compare.disabled, b.Delete.disabled]).to.deep.equal([true, false]);
        ticks[1].click();
        expect(b.Compare.disabled).to.be.false;

        // the earlier snapshot is compared against the later
        b.Compare.click();
        expect(shown.map(data => [data.tab, data.from.number, data.to.number])).to.deep.equal([['Memory', 1, 2]]);
        // a snapshot's link shows it alone
        panel.el.querySelector('.pci-link').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        expect([shown[1].from, shown[1].to.number]).to.deep.equal([null, 1]);

        b.Delete.click();
        expect(panel.el.querySelectorAll('.pci-lrow')).to.have.length(0);
        expect(b.Compare.disabled).to.be.true;
        expect(b['Delete all'].disabled).to.be.true;
    });

    it('sits on the tabs that measure sizes and keeps its snapshots when the panel is built again', function () {
        const inspector = new Inspector(createInspectorApp());
        const root = /** @type {any} */ (inspector)._host.shadowRoot;
        expect(root.querySelectorAll('.pci-snapshots')).to.have.length(5);
        const memory = /** @type {any} */ (inspector)._snapshotPanels.memory;
        memory.capture();
        // docking back from a window of its own builds the panel anew
        /** @type {any} */ (inspector)._buildDom();
        const again = /** @type {any} */ (inspector)._snapshotPanels.memory;
        expect(again).to.not.equal(memory);
        expect(again.el.querySelectorAll('.pci-lrow')).to.have.length(1);
        inspector.destroy();
    });

    it('opens treemaps in tabs of their own, one per snapshot or pair, each closable', function () {
        const inspector = /** @type {any} */ (new Inspector(createInspectorApp()));
        const root = () => inspector._host.shadowRoot;
        const tabs = () => [...root().querySelectorAll('.pci-tab-closable')].map(b => b.firstChild.textContent);
        const full = () => root().querySelector('.pci-body').classList.contains('pci-full');
        inspector._setTab('memory');
        const memory = inspector._snapshotPanels.memory;
        const first = memory.capture();
        const second = memory.capture();
        memory.open(first);
        memory.open(second, first);
        expect(tabs()).to.deep.equal(['Memory #1', 'Memory #1→#2']);
        // the comparison shows, over the whole height of the panel
        expect(inspector._tab).to.equal('treemap2');
        expect(full()).to.be.true;
        expect(inspector._panels.treemap2.style.display).to.equal('');
        expect(inspector._panels.treemap1.style.display).to.equal('none');
        expect(inspector._panels.memory.style.display).to.equal('none');

        // opening one already open switches to its tab
        memory.open(first);
        expect(tabs()).to.have.length(2);
        expect(inspector._tab).to.equal('treemap1');

        // the tabs are built again with the panel
        inspector._buildDom();
        inspector._setTab('treemap1');
        expect(tabs()).to.deep.equal(['Memory #1', 'Memory #1→#2']);

        // closing the tab shown goes back to the tab its snapshots came from
        root().querySelector('.pci-tab-close').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        expect(tabs()).to.deep.equal(['Memory #1→#2']);
        expect(inspector._tab).to.equal('memory');
        expect(full()).to.be.false;
        expect(inspector._panels.treemap1).to.be.undefined;
        inspector.destroy();
    });

    it('links a box to the tab listing what it measured, while that tab still lists it', function () {
        giveLayout(window);
        const app = createInspectorApp();
        const device = app.graphicsDevice;
        const texture = new Texture(device, { name: 'albedo', width: 64, height: 64, format: PIXELFORMAT_RGBA8, mipmaps: false });
        device.textures.add(texture);
        const inspector = /** @type {any} */ (new Inspector(app));
        const root = inspector._host.shadowRoot;
        inspector._setTab('memory');
        const memory = inspector._snapshotPanels.memory;
        memory.open(memory.capture());
        const box = () => [...root.querySelectorAll('.pci-tm-leaf')].find(el => el.querySelector('span')?.textContent.includes('albedo'));
        expect(box().classList.contains('pci-tm-link')).to.be.true;

        box().dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        expect(inspector._tab).to.equal('textures');
        expect(inspector._textureList.selected).to.equal(texture);

        // once the texture is gone, the treemap stays and says so
        inspector._setTab('treemap1');
        texture.destroy();
        device.textures.delete(texture);
        box().dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        expect(inspector._tab).to.equal('treemap1');
        expect(root.querySelector('.pci-tm-tip').textContent).to.include('the Textures tab no longer lists it');
        inspector.destroy();
    });
});

/**
 * @returns {any} An app stub with just what the inspector touches.
 */
function createInspectorApp() {
    const app = /** @type {any} */ (new EventHandler());
    app.graphicsDevice = new NullGraphicsDevice(document.createElement('canvas'));
    app.scene = Object.assign(new EventHandler(), { immediate: {}, defaultDrawLayer: null });
    app.systems = {};
    app.stats = { frame: {} };
    app.timeScale = 1;
    app.root = new GraphNode('root');
    app.assets = new AssetRegistry(null);
    app._entityIndex = {};
    return app;
}

describe('Treemap view', function () {
    beforeEach(function () {
        jsdomSetup();
        giveLayout(window);
    });

    afterEach(function () {
        jsdomTeardown();
    });

    const items = [
        { key: 'a', group: ['Textures', 'other'], name: 'albedo', size: 600 },
        { key: 'b', group: ['Textures', 'other'], name: 'normal', size: 300 },
        { key: 'c', group: ['Vertex buffers'], name: 'wall', size: 100 },
        { key: 'd', group: ['Vertex buffers'], name: 'floor', size: 50 }
    ];
    const data = (to, from = null) => ({ tab: 'Memory', measure: 'GPU memory', to, from });
    const draw = (treemap) => {
        const view = new TreemapView(treemap);
        document.body.appendChild(view.el);
        view.render();
        return view;
    };
    const names = () => [...document.querySelectorAll('.pci-tm-leaf span:first-child')].map(span => span.textContent);

    it('draws a box per item inside a box per group, coloured by the group at the top', function () {
        const view = draw(data(snapshot(items)));
        expect(view.title).to.equal('Memory #1');
        const tree = view.tree;
        // a group holding a single group is drawn as one
        expect(tree.kids.map(kid => kid.name)).to.deep.equal(['Textures / other', 'Vertex buffers']);
        expect(names()).to.have.members(['albedo', 'normal', 'wall', 'floor']);
        expect(document.querySelectorAll('.pci-tm-group')).to.have.length(2);
        const legend = [...document.querySelectorAll('.pci-tm-legend span')].map(span => span.textContent);
        expect(legend).to.deep.equal(['Textures / other', 'Vertex buffers']);

        // opening a group draws only what it holds
        view.zoomTo(tree.kids[1].id);
        expect(names()).to.have.members(['wall', 'floor']);
        expect(document.querySelector('.pci-tm-crumbs').textContent).to.match(/^everything \/ Vertex buffers · 150 B/);
        document.querySelector('.pci-tm-crumb').dispatchEvent(new window.MouseEvent('click'));
        expect(document.querySelectorAll('.pci-tm-leaf')).to.have.length(4);
    });

    it('compares two snapshots, marking what was added and removed', function () {
        const later = [
            { key: 'a', group: ['Textures', 'other'], name: 'albedo', size: 600 },
            { key: 'b', group: ['Textures', 'other'], name: 'normal', size: 400 },
            { key: 'e', group: ['Vertex buffers'], name: 'roof', size: 80 },
            { key: 'd', group: ['Vertex buffers'], name: 'floor', size: 50 }
        ];
        const view = draw(data(snapshot(later, 2), snapshot(items, 1)));
        expect(view.title).to.equal('Memory #1→#2');
        expect(document.querySelector('.pci-tm-summary').textContent).to.include('1 item added, 1 removed, 1 changed');
        const leaf = name => [...document.querySelectorAll('.pci-tm-leaf')].find(el => el.querySelector('span')?.textContent === name);
        // the box of a changed item is its larger size, with the change marked as a band
        expect(leaf('normal').className).to.equal('pci-tm-leaf pci-tm-cmp');
        expect(leaf('normal').querySelector('.pci-tm-part.pci-tm-added')).to.exist;
        expect(leaf('albedo').querySelector('.pci-tm-part')).to.not.exist;
        expect(leaf('wall').querySelector('.pci-tm-part.pci-tm-removed')).to.exist;
        expect(view.tree.value).to.equal(1130);
        expect(view.tree.was).to.equal(1050);

        // sized by change, only what changed is drawn
        const toggle = /** @type {HTMLInputElement} */ (document.querySelector('.pci-treemap .pci-check input'));
        toggle.click();
        expect([...document.querySelectorAll('.pci-tm-leaf')].map(el => el.className))
        .to.have.members(['pci-tm-leaf pci-tm-added', 'pci-tm-leaf pci-tm-added', 'pci-tm-leaf pci-tm-removed']);
    });

    it('magnifies with Ctrl and the wheel, and draws again only when its size changes', function () {
        const view = draw(data(snapshot(items)));
        const scale = () => document.querySelector('.pci-tm-scale').textContent;
        const viewport = document.querySelector('.pci-tm-view');
        viewport.dispatchEvent(new window.WheelEvent('wheel', { deltaY: -100, cancelable: true }));
        expect(scale()).to.equal('100%');
        const wheel = new window.WheelEvent('wheel', { deltaY: -100, ctrlKey: true, cancelable: true });
        viewport.dispatchEvent(wheel);
        expect(wheel.defaultPrevented).to.be.true;
        expect(scale()).to.equal('125%');
        expect(document.querySelector('.pci-tm-box').style.width).to.equal('1000px');

        const first = document.querySelector('.pci-tm-leaf');
        view.fit();
        expect(document.querySelector('.pci-tm-leaf')).to.equal(first);
        Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 400 });
        view.fit();
        expect(document.querySelector('.pci-tm-leaf')).to.not.equal(first);
    });
});
