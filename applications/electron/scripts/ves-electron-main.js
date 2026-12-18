const path = require('path');
const os = require('os');

// Update to override the supported VS Code API version.
// process.env.VSCODE_API_VERSION = '1.50.0'

// Use a set of builtin plugins in our application.
process.env.THEIA_DEFAULT_PLUGINS = `local-dir:${path.resolve(__dirname, '..', 'plugins')}`;

// Lookup inside the user's home folder for more plugins, and accept user-defined paths.
process.env.THEIA_PLUGINS = [
    process.env.THEIA_PLUGINS, `local-dir:${path.resolve(os.homedir(), '.vuengine', 'plugins')}`,
].filter(Boolean).join(',');

// Studio's own executable. The backend inherits this environment variable, and builds pass it to
// the engine's makefiles to run the Virtual C transpiler (Electron runs it as Node).
process.env.VUENGINE_STUDIO_EXECUTABLE = process.execPath;

// Handover to the auto-generated electron application handler.
require('../lib/backend/electron-main.js');
