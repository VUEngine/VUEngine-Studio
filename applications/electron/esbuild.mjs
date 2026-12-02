/**
 * This file can be edited to adjust the ESBuild build process.
 * To reset, delete this file and rerun theia build again.
 */
import esbuild from 'esbuild';
import { copy } from 'esbuild-plugin-copy';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'path';
import resolvePackagePath from 'resolve-package-path';
import { __dirname, browserOptions, watch } from './gen-esbuild.browser.mjs';
import { electronOptions } from './gen-esbuild.electron.mjs';
import { nodeOptions } from './gen-esbuild.node.mjs';

const require = createRequire(import.meta.url);

function onoIsomorphicFixPlugin() {
    return {
        name: 'ono-isomorphic-fix',
        setup(build) {
            build.onResolve({ filter: /^\.\/isomorphic\.node$/ }, args => {
                if (!/[\\/]@jsdevtools[\\/]ono[\\/]/.test(args.importer)) {
                    return;
                }
                return { path: path.join(path.dirname(args.importer), 'isomorphic.node.js') };
            });
        }
    };
}
nodeOptions.plugins.unshift(onoIsomorphicFixPlugin());

function onoCjsFixPlugin() {
    const cjsEntry = require.resolve('@jsdevtools/ono/cjs/index.js');
    return {
        name: 'ono-cjs-fix',
        setup(build) {
            build.onResolve({ filter: /^@jsdevtools\/ono$/ }, () => ({ path: cjsEntry }));
        }
    };
}
nodeOptions.plugins.unshift(onoCjsFixPlugin());

function dedupeForeignPackagesPlugin() {
    const projectRoot = path.resolve(__dirname, '..', '..');
    const vueportCheckout = path.join(projectRoot, 'modules', 'vueport') + path.sep;
    return {
        name: 'dedupe-foreign-packages',
        setup(build) {
            build.onResolve({ filter: /^[^./]/ }, async args => {
                if (!args.importer || (args.importer.startsWith(projectRoot) && !args.importer.startsWith(vueportCheckout))) {
                    return;
                }
                const resolved = await build.resolve(args.path, {
                    kind: args.kind,
                    resolveDir: __dirname,
                    pluginData: { dedupeForeignPackages: true }
                });
                // Fall through to the default resolver when this project does
                // not provide the package, rather than failing the build.
                return resolved.errors.length > 0 ? undefined : resolved;
            });
        }
    };
}

function assertVueportDepsAvailable() {
    const manifest = require('vueport-core/package.json');
    const missing = Object.keys(manifest.dependencies ?? {})
        .filter(dep => !resolvePackagePath(dep, __dirname));
    if (missing.length > 0) {
        throw new Error(
            `vueport-core depends on ${missing.join(', ')}, which this application cannot resolve. ` +
            'Declare them in vuengine-studio-extension so a single copy is shared.'
        );
    }
}

function brotliWasmWebPlugin() {
    const pkgWeb = path.join(path.dirname(require.resolve('brotli-wasm')), 'pkg.web');
    return {
        name: 'brotli-wasm-web',
        setup(build) {
            build.onResolve({ filter: /^brotli-wasm-web$/ }, () => ({ path: path.join(pkgWeb, 'brotli_wasm.js') }));
            build.onResolve({ filter: /^brotli-wasm-web-bytes$/ }, () => ({
                path: path.join(pkgWeb, 'brotli_wasm_bg.wasm'),
                namespace: 'brotli-wasm-web-bytes'
            }));
            build.onLoad({ filter: /.*/, namespace: 'brotli-wasm-web-bytes' }, async args => ({
                contents: await readFile(args.path),
                loader: 'binary'
            }));
        }
    };
}

assertVueportDepsAvailable();
for (const options of [browserOptions, nodeOptions, electronOptions]) {
    options.plugins.unshift(dedupeForeignPackagesPlugin());
}
browserOptions.plugins.unshift(brotliWasmWebPlugin());

const vueportRoot = path.dirname(resolvePackagePath('vueport-core', __dirname));
const backendEmulatorDir = path.join(__dirname, 'lib', 'backend', 'emulator');

const globOf = (...parts) => path.join(...parts).split(path.sep).join('/');
nodeOptions.plugins.push(copy({
    assets: [
        {
            from: globOf(vueportRoot, 'wasm', 'shrooms', 'core.wasm'),
            to: backendEmulatorDir
        },
        {
            from: globOf(vueportRoot, 'wasm', 'rcheevos', 'rcheevos.wasm'),
            to: backendEmulatorDir
        },
        {
            from: globOf(vueportRoot, 'wasm', 'rcheevos', 'rcheevos.js'),
            to: backendEmulatorDir
        },
        {
            from: globOf(vueportRoot, '..', '..', 'data', 'patches', '**', '*'),
            to: path.join(backendEmulatorDir, 'patches')
        }
    ]
}));

browserOptions.entryPoints['vb-worker'] = require.resolve('vueport-core/lib/worker/vb-worker.js');
browserOptions.entryPoints['vb-audio-worklet'] = require.resolve('vueport-core/lib/worker/vb-audio-worklet.js');
browserOptions.entryPoints['probe-worker'] = require.resolve('vueport-core/lib/probe/probe-fork-worker.js');
nodeOptions.entryPoints['image-converter-worker'] = require.resolve('vb-image-converter/lib/worker.js');

const browserContext = await esbuild.context(browserOptions);
const nodeContext = await esbuild.context(nodeOptions);
const electronContext = await esbuild.context(electronOptions);

if (watch) {
    await Promise.all([
        browserContext.watch(),
        nodeContext.watch(),
        electronContext.watch(),
    ]);
} else {
    try {
        await browserContext.rebuild();
        await browserContext.dispose();
        await nodeContext.rebuild();
        await nodeContext.dispose();
        await electronContext.rebuild();
        await electronContext.dispose();
    } catch {
        process.exit(1);
    }
}
