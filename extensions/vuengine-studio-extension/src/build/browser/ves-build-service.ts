import { CommandRegistry, CommandService, isOSX, isWindows, nls, PreferenceScope, PreferenceService } from '@theia/core';
import {
  ApplicationShell,
  ConfirmDialog,
  LabelProvider,
  LocalStorageService,
  QuickPickItem,
  QuickPickOptions,
  QuickPickService
} from '@theia/core/lib/browser';
import { FrontendApplicationState, FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state';
import { EnvVariablesServer } from '@theia/core/lib/common/env-variables';
import { Deferred } from '@theia/core/lib/common/promise-util';
import URI from '@theia/core/lib/common/uri';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { Emitter } from '@theia/core/shared/vscode-languageserver-protocol';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { FileChangesEvent, FileChangeType, FileStat } from '@theia/filesystem/lib/common/files';
import { isLinux } from '@theia/monaco-editor-core/esm/vs/base/common/platform';
import { ProcessOptions } from '@theia/process/lib/node';
import { TaskEndedInfo, TaskEndedTypes, TaskService } from '@theia/task/lib/browser/task-service';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { Systeminformation } from 'systeminformation';
import { VesCommonService } from '../../core/browser/ves-common-service';
import { clamp } from '../../editors/browser/components/Common/Utils';
import { GameConfigData } from '../../editors/browser/components/GameConfigEditor/GameConfigEditorTypes';
import { VesEmulatorCommands } from '../../emulator/browser/ves-emulator-commands';
import { VesEmulatorPreferenceIds } from '../../emulator/browser/ves-emulator-preferences';
import { VesFlashCartCommands } from '../../flash-cart/browser/ves-flash-cart-commands';
import { VesFlashCartPreferenceIds } from '../../flash-cart/browser/ves-flash-cart-preferences';
import { VesPluginsPathsService } from '../../plugins/browser/ves-plugins-paths-service';
import { VesPluginsService } from '../../plugins/browser/ves-plugins-service';
import { VesProcessWatcher } from '../../process/browser/ves-process-service-watcher';
import { VesProcessService, VesProcessType } from '../../process/common/ves-process-service-protocol';
import { VesProjectService } from '../../project/browser/ves-project-service';
import { ProjectContributor } from '../../project/browser/ves-project-types';
import { VesBuildCommands } from './ves-build-commands';
import { VesBuildPathsService } from './ves-build-paths-service';
import { VesBuildPreferenceIds } from './ves-build-preferences';
import {
  BUILD_MODE_DESCRIPTIONS,
  BuildArchiveFrequency,
  BuildLogLine,
  BuildLogLineFileLink,
  BuildLogLineType,
  BuildMode,
  BuildResult,
  BuildStatus,
  GccMatchedProblem,
  PrePostBuildTask,
  PrePostBuildTaskType,
  VirtualCTranspiler,
  WSL_ENGINE_BASE_PATH,
  WSL_ENGINE_CORE_PATH,
  WSL_ENGINE_PLATFORMS_PATH,
  WSL_ENGINE_PLUGINS_PATH,
  WSL_PROJECTS_PATH,
  WSL_USER_PLUGINS_PATH
} from './ves-build-types';

@injectable()
export class VesBuildService {
  @inject(ApplicationShell)
  protected readonly shell!: ApplicationShell;
  @inject(CommandRegistry)
  protected readonly commandRegistry!: CommandRegistry;
  @inject(CommandService)
  protected readonly commandService!: CommandService;
  @inject(EnvVariablesServer)
  protected envVariablesServer!: EnvVariablesServer;
  @inject(FileService)
  protected fileService!: FileService;
  @inject(FrontendApplicationStateService)
  protected readonly frontendApplicationStateService!: FrontendApplicationStateService;
  @inject(LabelProvider)
  protected readonly labelProvider!: LabelProvider;
  @inject(LocalStorageService)
  protected readonly localStorageService!: LocalStorageService;
  @inject(PreferenceService)
  protected readonly preferenceService!: PreferenceService;
  @inject(QuickPickService)
  protected readonly quickPickService!: QuickPickService;
  @inject(TaskService)
  protected readonly taskService!: TaskService;
  @inject(VesBuildPathsService)
  protected readonly vesBuildPathsService!: VesBuildPathsService;
  @inject(VesCommonService)
  protected readonly vesCommonService!: VesCommonService;
  @inject(VesPluginsPathsService)
  protected readonly vesPluginsPathsService!: VesPluginsPathsService;
  @inject(VesPluginsService)
  protected readonly vesPluginsService!: VesPluginsService;
  @inject(VesProjectService)
  protected readonly vesProjectService!: VesProjectService;
  @inject(VesProcessService)
  protected readonly vesProcessService!: VesProcessService;
  @inject(VesProcessWatcher)
  protected readonly vesProcessWatcher!: VesProcessWatcher;
  @inject(WorkspaceService)
  protected readonly workspaceService!: WorkspaceService;

  protected cpuInfo: Systeminformation.CpuData = {} as Systeminformation.CpuData;

  protected _ready = new Deferred<void>();
  get ready(): Promise<void> {
    return this._ready.promise;
  }

  // last build mode
  protected _lastBuildMode: string | undefined;
  protected readonly onDidChangeLastBuildModeEmitter = new Emitter<string | undefined>();
  readonly onDidChangeLastBuildMode = this.onDidChangeLastBuildModeEmitter.event;
  set lastBuildMode(mode: string | undefined) {
    this._lastBuildMode = mode;
    this.onDidChangeLastBuildModeEmitter.fire(mode);
    this.localStorageService.setData(this.getLastBuildModeStorageKey(), mode);
  }
  get lastBuildMode(): string | undefined {
    return this._lastBuildMode;
  }

  // last build total memory pools size
  protected _lastBuildTotalMemoryPoolsSize: number = 0;
  set lastBuildTotalMemoryPoolsSize(size: number) {
    this._lastBuildTotalMemoryPoolsSize = size;
    this.localStorageService.setData(this.getLastBuildTotalMemoryPoolsSizeStorageKey(), size);
  }
  get lastBuildTotalMemoryPoolsSize(): number {
    return this._lastBuildTotalMemoryPoolsSize;
  }

  // is queued
  protected _isQueued: boolean = false;
  protected readonly onDidChangeIsQueuedEmitter = new Emitter<boolean>();
  readonly onDidChangeIsQueued = this.onDidChangeIsQueuedEmitter.event;
  set isQueued(flag: boolean) {
    this._isQueued = flag;
    this.onDidChangeIsQueuedEmitter.fire(this._isQueued);
  }
  get isQueued(): boolean {
    return this._isQueued;
  }

  // build mode
  protected readonly onDidChangeBuildModeEmitter = new Emitter<BuildMode>();
  readonly onDidChangeBuildMode = this.onDidChangeBuildModeEmitter.event;

  // is cleaning
  protected _isCleaning: boolean = false;
  protected readonly onDidChangeIsCleaningEmitter = new Emitter<boolean>();
  readonly onDidChangeIsCleaning = this.onDidChangeIsCleaningEmitter.event;
  set isCleaning(flag: boolean) {
    this._isCleaning = flag;
    this.onDidChangeIsCleaningEmitter.fire(this._isCleaning);
  }
  get isCleaning(): boolean {
    return this._isCleaning;
  }

  // rom size
  protected _romSize: number = 0;
  protected readonly onDidChangeRomSizeEmitter = new Emitter<number>();
  readonly onDidChangeRomSize = this.onDidChangeRomSizeEmitter.event;
  set romSize(size: number) {
    this._romSize = size;
    this.onDidChangeRomSizeEmitter.fire(this._romSize);
  }
  get romSize(): number {
    return this._romSize;
  }

  // build status
  protected _buildStatus: BuildStatus = {
    active: false,
    stepsTotal: -1,
    stepsDone: -1,
    processManagerId: -1,
    processId: -1,
    progress: -1,
    log: [],
    buildMode: BuildMode.Beta,
    step: '',
    startDate: undefined,
    endDate: undefined,
  };
  protected readonly onDidChangeBuildStatusEmitter = new Emitter<BuildStatus>();
  readonly onDidChangeBuildStatus = this.onDidChangeBuildStatusEmitter.event;
  set buildStatus(status: BuildStatus) {
    this._buildStatus = status;
    this.onDidChangeBuildStatusEmitter.fire(this._buildStatus);
  }
  get buildStatus(): BuildStatus {
    return this._buildStatus;
  }

  // events
  protected readonly onDidStartBuildEmitter = new Emitter<void>();
  readonly onDidStartBuild = this.onDidStartBuildEmitter.event;
  protected readonly onDidFailBuildEmitter = new Emitter<void>();
  readonly onDidFailBuild = this.onDidFailBuildEmitter.event;
  protected readonly onDidSucceedBuildEmitter = new Emitter<void>();
  readonly onDidSucceedBuild = this.onDidSucceedBuildEmitter.event;

  async resetBuildStatus(step?: string): Promise<void> {
    const newBuildStatus = {
      ...this.buildStatus,
      active: false,
      endDate: new Date(),
    };

    if (step) {
      newBuildStatus.step = step;
    }

    this.buildStatus = newBuildStatus;
  }

  // Ends a build. The build stays active until the results are synced back from WSL: a build started
  // in the meantime would sync the project into WSL (deleting what isn't on the Windows side yet).
  protected async finishBuild(step: BuildResult): Promise<void> {
    try {
      await this.postBuildSyncWsl();
    } catch (e) {
      // Already reported in the build log by rsyncToWsl
      step = BuildResult.failed;
    }

    await this.resetBuildStatus(step);
    await this.afterBuild(step);
  }

  async afterBuild(step?: string): Promise<void> {
    if (step !== BuildResult.done) {
      this.onDidFailBuildEmitter.fire();
    } else {
      // Wait for up to two seconds for output ROM to have been copied by makefile
      // (The copy command has finished, but the kernel might still be writing out the buffered data.)
      let tries = 0;
      const romExistsCheckInterval = setInterval(async () => {
        if (await this.outputRomExists() || ++tries === 5) {
          clearInterval(romExistsCheckInterval);
          this.onDidSucceedBuildEmitter.fire();
        }
      }, 400);
    }
  }

  pushBuildLogLine(buildLogLine: BuildLogLine): void {
    this._buildStatus.log.push(buildLogLine);
    this.onDidChangeBuildStatusEmitter.fire(this._buildStatus);
  }

  appendBuildLogLine(partialBuildLogLine: Partial<BuildLogLine>): void {
    this._buildStatus.log[this._buildStatus.log.length - 1] = {
      ...this._buildStatus.log[this._buildStatus.log.length - 1],
      ...partialBuildLogLine,
      text: this._buildStatus.log[this._buildStatus.log.length - 1].text + (partialBuildLogLine.text ?? '')
    };
    this.onDidChangeBuildStatusEmitter.fire(this._buildStatus);
  }

  clearLogs(): void {
    this._buildStatus.log = [];
  }

  @postConstruct()
  protected init(): void {
    this.doInit();
  }

  protected async doInit(): Promise<void> {
    this.cpuInfo = await window.electronVesCore.getCpuInformation();
    await this.workspaceService.ready;
    this.lastBuildMode = await this.localStorageService.getData(this.getLastBuildModeStorageKey());
    this.lastBuildTotalMemoryPoolsSize = await this.localStorageService.getData(this.getLastBuildTotalMemoryPoolsSizeStorageKey()) ?? 0;
    await this.resetBuildStatus();
    this.bindEvents();
  }

  async doBuild(force: boolean = false): Promise<void> {
    if (!this.workspaceService.opened) {
      return;
    }

    if (this.isQueued) {
      if (!force) {
        this.isQueued = false;
      }
    } else if (this.isCleaning) {
      this.isQueued = true;
    } else if (this.buildStatus.active) {
      if (!force) {
        this.commandService.executeCommand(VesBuildCommands.WIDGET_TOGGLE.id);
      }
    } else {
      await this.build();
      if (this.preferenceService.get(VesEmulatorPreferenceIds.EMULATOR_AUTO_QUEUE)) {
        this.commandService.executeCommand(VesEmulatorCommands.RUN.id);
      }
      if (this.preferenceService.get(VesFlashCartPreferenceIds.FLASH_CARTS_AUTO_QUEUE)) {
        this.commandService.executeCommand(VesFlashCartCommands.FLASH.id);
      }
    }
  }

  getNumberOfWarnings(): number {
    return this.buildStatus.log.filter(
      l => l.type === BuildLogLineType.Warning
    ).length;
  }

  getNumberOfErrors(): number {
    return this.buildStatus.log.filter(
      l => l.type === BuildLogLineType.Error
    ).length;
  }

  async outputRomExists(): Promise<boolean> {
    const romUri = await this.getDefaultRomUri();
    return romUri !== undefined && this.fileService.exists(romUri);
  }

  // TODO: save this in local storage after build instead of determining on each program start
  protected async determineRomSize(): Promise<void> {
    const romUri = await this.getDefaultRomUri();
    if (romUri && await this.fileService.exists(romUri)) {
      const outputRom = await this.fileService.resolve(romUri, { resolveMetadata: true });
      this.romSize = outputRom.size;
    } else {
      this.romSize = 0;
    }

    this._ready.resolve();
  }

  protected printCpuInformation(): void {
    this.pushBuildLogLine({
      type: BuildLogLineType.Headline,
      text: nls.localize('vuengine/build/cpuInformation', 'CPU Information'),
      timestamp: Date.now(),
    });

    this.pushBuildLogLine({
      type: BuildLogLineType.Normal,
      text: `${nls.localize('vuengine/build/model', 'Model')}: ${this.cpuInfo.manufacturer} ${this.cpuInfo.brand}`,
      timestamp: Date.now(),
    });

    this.pushBuildLogLine({
      type: BuildLogLineType.Normal,
      text: `${nls.localize('vuengine/build/physicalCores', 'Physical Cores')}: ${this.cpuInfo.physicalCores}`,
      timestamp: Date.now(),
    });

    this.pushBuildLogLine({
      type: BuildLogLineType.Normal,
      text: `${nls.localize('vuengine/build/logicalCores', 'Logical Cores')}: ${this.cpuInfo.cores}`,
      timestamp: Date.now(),
    });

    this.pushBuildLogLine({
      type: BuildLogLineType.Normal,
      text: `${nls.localize('vuengine/build/performanceCores', 'Performance Cores')}: ${this.cpuInfo.performanceCores}`,
      timestamp: Date.now(),
    });

    this.pushBuildLogLine({
      type: BuildLogLineType.Normal,
      text: `${nls.localize('vuengine/build/efficiencyCores', 'Efficiency Cores')}: ${this.cpuInfo.efficiencyCores}`,
      timestamp: Date.now(),
    });

    this.pushBuildLogLine({
      type: BuildLogLineType.Normal,
      text: '',
      timestamp: Date.now(),
    });
  }

  protected async bindEvents(): Promise<void> {
    // must wait for preference service to be ready, otherwise onPreferenceChanged would fire when preference values are initially set
    await this.preferenceService.ready;

    // init flags
    this.frontendApplicationStateService.onStateChanged(
      async (state: FrontendApplicationState) => {
        if (state === 'ready') {
          await this.determineRomSize();
        }
      }
    );

    // watch for preference changes
    this.preferenceService.onPreferenceChanged(
      ({ preferenceName }) => {
        switch (preferenceName) {
          case VesBuildPreferenceIds.BUILD_MODE:
            const newValue = this.preferenceService.get(VesBuildPreferenceIds.BUILD_MODE) as BuildMode;
            this.onDidChangeBuildModeEmitter.fire(newValue);
            break;
        }
      }
    );

    this.vesProcessWatcher.onDidReceiveError(async ({ pId }) => {
      if (this.buildStatus.processManagerId === pId) {
        await this.finishBuild(BuildResult.failed);
      }
    });

    this.vesProcessWatcher.onDidExitProcess(async ({ pId, event }) => {
      if (this.buildStatus.processManagerId === pId) {
        await this.finishBuild(event.code === 0 ? BuildResult.done : BuildResult.failed);
      }
    });

    // @ts-ignore
    const onData = ({ pId, data }) => {
      if (this.buildStatus.processManagerId === pId) {
        data
          .trim() // remove trailing newline
          .split(/\n/) // split by newline
          .forEach((d: string) => {
            if (!d.includes('(skip)')) {
              this.pushBuildLogLine(this.parseBuildOutput(d));
            }
          });
      }
    };

    this.vesProcessWatcher.onDidReceiveOutputStreamData(onData);
    this.vesProcessWatcher.onDidReceiveErrorStreamData(onData);

    this.onDidStartBuild(async () => {
      if (this.preferenceService.get(VesBuildPreferenceIds.AUTO_CLOSE_WIDGET_ON_BUILD_START)) {
        this.commandService.executeCommand(VesBuildCommands.WIDGET_TOGGLE.id, false);
      }
    });

    this.onDidSucceedBuild(async () => {
      /* await */ this.determineRomSize();
      await this.runPostBuildTasks();

      const numberOfWarnings = this.getNumberOfWarnings();
      if (!numberOfWarnings && this.preferenceService.get(VesBuildPreferenceIds.AUTO_CLOSE_WIDGET_ON_SUCCESS)) {
        this.commandService.executeCommand(VesBuildCommands.WIDGET_TOGGLE.id, false);
      }

      await this.copyToBuildArchive();
    });

    this.onDidFailBuild(async () => {
      this.romSize = 0;
      if (this.preferenceService.get(VesBuildPreferenceIds.AUTO_OPEN_WIDGET_ON_ERROR)) {
        this.commandService.executeCommand(VesBuildCommands.WIDGET_TOGGLE.id, true);
      }
    });

    this.onDidChangeBuildMode(async buildMode => {
      if (!this.workspaceService.opened) {
        return;
      }

      // delete library files to force rebuild
      await this.deleteLibraryFiles();

      // To keep default ROM in sync with the currently selected build mode,
      // delete default ROM and copy over build mode ROM to this location, if it exists.
      await this.deleteRom();
      const defaultRomUri = await this.getDefaultRomUri();
      const modeRomUri = await this.getBuildModeRomUri(buildMode);

      if (defaultRomUri !== undefined && modeRomUri !== undefined) {
        if (await this.fileService.exists(modeRomUri)) {
          await this.fileService.copy(modeRomUri, defaultRomUri);
        }
      }
    });

    // remove transpiled files from build folder if a .c or .h file gets moved
    // to prevent duplicate symbol build errors
    this.fileService.onDidFilesChange(async (fileChangesEvent: FileChangesEvent) => {
      fileChangesEvent.changes.map(change => {
        if (change.resource.scheme === 'file' &&
          (change.resource.path.ext === '.c' || change.resource.path.ext === '.h') &&
          change.type === FileChangeType.DELETED) {
          this.removeTranspiledObjectFile(change.resource);
        }
      });
    });
  }

  protected async removeTranspiledObjectFile(fileUri: URI): Promise<void> {
    await this.workspaceService.ready;

    const roots = this.workspaceService.tryGetRoots();
    const workspaceRootUri = roots[0].resource;

    let parentFileStat: FileStat | undefined;
    roots.forEach(r => {
      if (r.resource.isEqualOrParent(fileUri)) {
        parentFileStat = r;
      }
    });

    if (parentFileStat === undefined) {
      return;
    }

    const relativePath = parentFileStat.resource.relative(fileUri);
    if (relativePath === undefined) {
      return;
    }

    const parentFolderName = parentFileStat.name;

    const buildFolderWorkingUri = workspaceRootUri
      .resolve('build')
      .resolve('working');

    const subFolder = relativePath.fsPath().split(isWindows ? '\\' : '/')[0];
    const buildModeLc = (this.preferenceService.get(VesBuildPreferenceIds.BUILD_MODE) as BuildMode).toLowerCase();

    let buildFolderBaseUri = buildFolderWorkingUri.resolve(subFolder);
    const toDeleteBaseUris: URI[] = [];

    if ((subFolder === 'source')) {
      buildFolderBaseUri = buildFolderWorkingUri
        .resolve('objects')
        .resolve(buildModeLc);

      Object.values(BuildMode).forEach(bm => toDeleteBaseUris.push(buildFolderWorkingUri
        .resolve('objects')
        .resolve(bm.toLowerCase())));
    } else {
      toDeleteBaseUris.push(buildFolderBaseUri);
    }

    const buildFolderFileUri = buildFolderBaseUri
      .resolve(parentFolderName)
      .resolve(relativePath.dir.fsPath())
      .resolve(`${relativePath.name}.o`);

    const adjustPath = (p: string) => isWindows ? p.replace(/\\/g, '\/') : p;

    const buildFolderFileRelativeUri = workspaceRootUri.relative(buildFolderFileUri);
    if (!buildFolderFileRelativeUri) {
      return;
    }

    const buildFolderFileRelativePath = `${adjustPath(buildFolderFileRelativeUri.fsPath())}\n`;

    const shasum = window.electronVesCore.sha1(buildFolderFileRelativePath);

    await Promise.all(toDeleteBaseUris.map(async u => {
      const hashFileUri = (subFolder === 'source')
        ? u.resolve('hashes')
          .resolve(parentFolderName)
          .resolve(`${shasum}.o`)
        : u.resolve(parentFolderName)
          .resolve('hashes')
          .resolve(`${shasum}.o`);

      if (await this.fileService.exists(hashFileUri)) {
        await this.fileService.delete(hashFileUri);
      }

      const relativeHashFile = workspaceRootUri.relative(hashFileUri);
      if (relativeHashFile) {
        await this.deleteInWslBuild([adjustPath(relativeHashFile.fsPath())]);
      }
    }));
  };

  // get number of all libraries for which there are no lib*.a files in build folder
  // Asynchronous file checks: a synchronous search through Electron's main process blocks the whole UI
  // while it waits
  protected async getNumberOfLibrariesToBuild(allPluginNames: string[]): Promise<number> {
    const allLibs = ['core', 'VirtualBoy', ...allPluginNames.map(pluginName => pluginName.split('/').pop())];
    const buildPathUri = await this.getBuildPathUri();
    const buildModeLc = (this.preferenceService.get(VesBuildPreferenceIds.BUILD_MODE) as BuildMode).toLowerCase();
    const missing = await Promise.all(allLibs.map(async libName =>
      !await this.fileService.exists(buildPathUri.resolve(`lib${libName}.a`)) &&
      !await this.fileService.exists(buildPathUri.resolve('working').resolve('libraries').resolve(buildModeLc).resolve(`lib${libName}-${buildModeLc}.a`))
    ));

    return missing.filter(Boolean).length;
  }

  protected async build(): Promise<void> {
    // -1 until make runs: process ids start at 0, and the exit of a WSL sync process must not be taken for make's
    let processManagerId = -1;
    let processId = -1;
    const buildMode = this.preferenceService.get(VesBuildPreferenceIds.BUILD_MODE) as BuildMode;

    const buildAll = this.preferenceService.get(VesBuildPreferenceIds.BUILD_ALL) as boolean;
    const allPluginNames = this.vesPluginsService.getActualUsedPluginNames();

    // Active from the start: the pre-build tasks and the WSL sync can take a while, and a second build
    // started meanwhile would sync the project into WSL under the first one's feet. The log starts right
    // away too, so that the click visibly does something; the number of steps is refined below.
    this.buildStatus = {
      active: true,
      stepsTotal: 2 * (allPluginNames.length + 3), // plugins + core + platform + game, preprocess & build each
      stepsDone: 0,
      processManagerId,
      processId,
      progress: 0,
      log: [],
      buildMode,
      step: '',
      startDate: new Date(),
      endDate: undefined,
    };

    // The build widget redraws on a timer that this event starts: fired only after the pre-build tasks and the
    // WSL sync, the log stayed frozen during them, which looked like a long silent wait after clicking Build
    this.onDidStartBuildEmitter.fire();

    this.printCpuInformation();

    const libsToBuild = buildAll
      ? allPluginNames.length + 2 // plugins + core + platform
      : await this.getNumberOfLibrariesToBuild(allPluginNames);
    this.buildStatus = {
      ...this.buildStatus,
      stepsTotal: 2 * (libsToBuild + 1), // + game, preprocess & build each
    };

    this.lastBuildMode = buildMode;
    this.lastBuildTotalMemoryPoolsSize = this.getTotalMemoryPoolsSize();

    try {
      await this.runPreBuildTasks();
      await this.preBuildSyncWsl();

      // Aborted while preparing: don't start make
      if (!this.buildStatus.active) {
        await this.afterBuild(BuildResult.aborted);
        return;
      }

      this.buildStatus = {
        ...this.buildStatus,
        active: true,
        step: nls.localize('vuengine/build/building', 'Building'),
      };

      const buildParams = await this.getBuildProcessParams();
      console.info('Starting build with params', buildParams);
      await this.deleteRom();
      ({ processManagerId, processId } = await this.vesProcessService.launchProcess(VesProcessType.Raw, buildParams));

    } catch (e) {
      let error = 'An error occured';

      if (typeof e === 'string') {
        error = e;
      } else if (e instanceof Error) {
        error = e.message;
      }

      this.pushBuildLogLine({
        text: error,
        timestamp: Date.now(),
        type: BuildLogLineType.Error,
      });

      await this.finishBuild(BuildResult.failed);
    }

    this.buildStatus = {
      ...this.buildStatus,
      processManagerId,
      processId,
    };
  }

  protected async getBuildProcessParams(): Promise<ProcessOptions> {
    await this.preferenceService.ready;
    await this.workspaceService.ready;

    const useWslPreference = this.preferenceService.get(VesBuildPreferenceIds.USE_WSL) as boolean;
    const buildWithWsl = useWslPreference && this.vesCommonService.isWslInstalled;

    const workspaceRootUri = this.workspaceService.tryGetRoots()[0]?.resource;
    const buildMode = (this.preferenceService.get(VesBuildPreferenceIds.BUILD_MODE) as string).toLowerCase();
    const buildAll = this.preferenceService.get(VesBuildPreferenceIds.BUILD_ALL) as boolean;
    const dumpElf = this.preferenceService.get(VesBuildPreferenceIds.DUMP_ELF) as boolean;
    const pedanticWarnings = this.preferenceService.get(VesBuildPreferenceIds.PEDANTIC_WARNINGS) as boolean;
    const engineUri = await this.vesBuildPathsService.getEngineUri();
    const engineCoreUri = await this.vesBuildPathsService.getEngineCoreUri();
    const enginePlatformsUri = await this.vesBuildPathsService.getEnginePlatformsUri();
    const enginePluginsUri = await this.vesBuildPathsService.getEnginePluginsUri();
    const userPluginsUri = await this.vesPluginsPathsService.getUserPluginsUri();
    const compilerUri = await this.vesBuildPathsService.getCompilerUri(buildWithWsl);
    const makeUri = await this.vesBuildPathsService.getMakeUri(buildWithWsl);
    const quickJsUri = await this.vesBuildPathsService.getQuickJsUri(buildWithWsl);
    const makefileUri = await this.getMakefileUri(workspaceRootUri, engineCoreUri);
    const transpilerQuickJsUri = await this.getTranspilerQuickJsUri(quickJsUri, buildWithWsl);

    // TODO: remove check when https://github.com/VUEngine/VUEngine-Studio/issues/15 is resolved
    await this.checkPathsForSpaces(workspaceRootUri, engineUri, userPluginsUri);

    const pathUris: URI[] = [
      compilerUri.resolve('bin'),
      compilerUri.resolve('libexec').resolve('gcc').resolve('v810').resolve('4.7.4'),
      makeUri,
      quickJsUri,
    ];

    if (isOSX) {
      const sedUri = await this.vesBuildPathsService.getSedUri(false);
      pathUris.push(sedUri);
    }

    if (isWindows) {
      const winPaths = await Promise.all(pathUris.map(async p => this.convertToEnvPath(buildWithWsl, p)));
      let projectPath = this.convertToEnvPath(buildWithWsl, workspaceRootUri);
      if (buildWithWsl) {
        const realtiveProjectPath = projectPath.replace(/[/\\]+$/, '').split(/[/\\]/).pop();
        projectPath = `${WSL_PROJECTS_PATH}${realtiveProjectPath}`;
      }
      const engineCorePath = buildWithWsl
        ? WSL_ENGINE_CORE_PATH
        : this.convertToEnvPath(buildWithWsl, engineCoreUri);
      const enginePlatformsPath = buildWithWsl
        ? WSL_ENGINE_PLATFORMS_PATH
        : this.convertToEnvPath(buildWithWsl, enginePlatformsUri);
      const enginePluginsPath = buildWithWsl
        ? WSL_ENGINE_PLUGINS_PATH
        : this.convertToEnvPath(buildWithWsl, enginePluginsUri);
      const userPluginsPath = buildWithWsl
        ? WSL_USER_PLUGINS_PATH
        : this.convertToEnvPath(buildWithWsl, userPluginsUri);

      const preMakeArgs = [
        'cd', projectPath, '&&',
        'export', `PATH=${winPaths.join(':')}:$PATH`,
        'LC_ALL=C',
        `BUILD_ALL=${buildAll ? 1 : 0}`,
        `MAKE_JOBS=${this.getThreads()}`,
        'PREPROCESSING_WAIT_FOR_LOCK_DELAY_FACTOR=0.0',
        `DUMP_ELF=${dumpElf ? 1 : 0}`,
        `PRINT_PEDANTIC_WARNINGS=${pedanticWarnings ? 1 : 0}`,
        ...(transpilerQuickJsUri ? [`VUENGINE_QUICKJS="${this.convertToEnvPath(buildWithWsl, transpilerQuickJsUri)}"`] : []),
        '&&',
      ];
      const makeArgs = [
        'make', 'all',
        '-e', `TYPE=${buildMode}`,
        `ENGINE_FOLDER=${engineCorePath}`,
        `PLATFORMS_FOLDER=${enginePlatformsPath}`,
        `PLUGINS_FOLDER=${enginePluginsPath}`,
        `USER_PLUGINS_FOLDER=${userPluginsPath}`,
        '-f', this.convertToEnvPath(buildWithWsl, makefileUri),
      ];

      if (buildWithWsl) {
        return {
          command: 'wsl.exe',
          args: [
            ...preMakeArgs,
            'taskset',
            this.getProcessorAffinityMask(),
            ...makeArgs,
          ],
          options: {
            cwd: await this.fileService.fsPath(workspaceRootUri)
          },
        };
      } else {
        return {
          command: 'cmd.exe',
          args: [
            '/c', 'start',
            '/affinity', this.getProcessorAffinityMask(),
            '/b',
            '/wait',
            '/realtime',
            await this.fileService.fsPath(await this.vesBuildPathsService.getMsysBashUri()),
            '--login',
            '-c', [
              ...preMakeArgs,
              ...makeArgs,
            ].join(' '),
          ],
          options: {
            cwd: await this.fileService.fsPath(workspaceRootUri),
          }
        };
      }
    }

    const paths = await Promise.all(pathUris.map(async p => this.fileService.fsPath(p)));
    const pathEnvVar = await this.envVariablesServer.getValue('PATH');
    if (pathEnvVar !== undefined) {
      paths.push(pathEnvVar.value!);
    }

    let command = 'make';
    let args = [
      'all',
      '-e', `TYPE=${buildMode}`,
      '-f', this.convertToEnvPath(buildWithWsl, makefileUri),
      '-C', this.convertToEnvPath(buildWithWsl, workspaceRootUri),
    ];

    if (isLinux) {
      command = 'taskset';
      args = [
        this.getProcessorAffinityMask(),
        'make',
        ...args,
      ];
    }

    return {
      command,
      args,
      options: {
        cwd: await this.fileService.fsPath(workspaceRootUri),
        env: {
          BUILD_ALL: buildAll ? 1 : 0,
          DUMP_ELF: dumpElf ? 1 : 0,
          ENGINE_FOLDER: this.convertToEnvPath(buildWithWsl, engineCoreUri),
          PLATFORMS_FOLDER: this.convertToEnvPath(buildWithWsl, enginePlatformsUri),
          LC_ALL: 'C',
          PREPROCESSING_WAIT_FOR_LOCK_DELAY_FACTOR: '0.000',
          MAKE_JOBS: this.getThreads(),
          PATH: paths.join(':'),
          PLUGINS_FOLDER: this.convertToEnvPath(buildWithWsl, enginePluginsUri),
          USER_PLUGINS_FOLDER: this.convertToEnvPath(buildWithWsl, userPluginsUri),
          PRINT_PEDANTIC_WARNINGS: pedanticWarnings ? 1 : 0,
          ...(transpilerQuickJsUri ? { VUENGINE_QUICKJS: transpilerQuickJsUri.path.fsPath() } : {}),
        },
      },
    };
  }

  /**
   * The QuickJS executable the engine's makefiles run the new Virtual C transpiler with (as VUENGINE_QUICKJS), or
   * undefined to let them use the legacy shell scripts. It is the qjs that Studio ships for each platform; WSL builds
   * get the Linux one (the Windows installer includes it). Engines without the transpiler ignore VUENGINE_QUICKJS.
   */
  protected async getTranspilerQuickJsUri(quickJsUri: URI, buildWithWsl: boolean): Promise<URI | undefined> {
    if (this.preferenceService.get(VesBuildPreferenceIds.VIRTUAL_C_TRANSPILER) !== VirtualCTranspiler.TypeScript) {
      return undefined;
    }

    const qjsUri = quickJsUri.resolve(isWindows && !buildWithWsl ? 'qjs.exe' : 'qjs');
    return await this.fileService.exists(qjsUri) ? qjsUri : undefined;
  }

  protected async checkPathsForSpaces(workspaceRootUri: URI, engineUri: URI, userPluginsUri: URI): Promise<void> {
    if (/\s/.test(await this.fileService.fsPath(workspaceRootUri))) {
      throw new Error(
        `${nls.localize('vuengine/build/errorProjectPathMustNotContainSpaces', 'Error: Project path must not contain spaces. Your project path:')}\n` +
        this.labelProvider.getLongName(workspaceRootUri));
    } else if (/\s/.test(await this.fileService.fsPath(engineUri))) {
      throw new Error(
        `${nls.localize('vuengine/build/errorEnginePathMustNotContainSpaces', 'Error: Engine path must not contain spaces. Your engine path:')}\n` +
        this.labelProvider.getLongName(engineUri));
    } else if (/\s/.test(await this.fileService.fsPath(userPluginsUri))) {
      throw new Error(
        `${nls.localize('vuengine/build/errorUserPluginsPathMustNotContainSpaces', 'Error: User Plugins path must not contain spaces. Your user plugins path:')}\n` +
        this.labelProvider.getLongName(userPluginsUri));
    }
  }

  protected async deleteRom(): Promise<void> {
    const romUri = await this.getDefaultRomUri();
    if (romUri && await this.fileService.exists(romUri)) {
      await this.fileService.delete(romUri);
    }
  }

  protected async getBuildPathUri(buildMode?: BuildMode): Promise<URI> {
    await this.workspaceService.ready;
    const workspaceRootUri = this.workspaceService.tryGetRoots()[0]?.resource;

    const buildPathUri = workspaceRootUri?.resolve('build');
    if (!buildPathUri) {
      return new URI();
    }

    return buildMode
      ? buildPathUri
        .resolve('working')
        .resolve('objects')
        .resolve(buildMode.toLowerCase())
      : buildPathUri;
  }

  protected parseBuildOutput(data: string): BuildLogLine {
    let text = data.trim();
    this.buildStatus.step = text;
    const textLowerCase = text.toLowerCase();
    let optimizedText;
    let type = BuildLogLineType.Normal;
    let file: BuildLogLineFileLink | undefined;
    let problem;

    if (textLowerCase.startsWith('starting build')) {
      type = BuildLogLineType.Headline;
    } else if (textLowerCase.startsWith('finding ')) {
      type = BuildLogLineType.Headline;
    } else if (textLowerCase.startsWith('build finished')) {
      type = BuildLogLineType.Done;
    } else if (textLowerCase.includes('preprocessing') || textLowerCase.includes('building')) {
      type = BuildLogLineType.Headline;
      this.buildStatus.stepsDone++;
      this.buildStatus.progress = this.computeProgress();
      const stepsDoneLabel = this.buildStatus.stepsDone.toString().padStart(
        this.buildStatus.stepsTotal.toString().length,
        '0'
      );
      text = `(${stepsDoneLabel}/${this.buildStatus.stepsTotal}) ${text}`;
    } else if (textLowerCase.startsWith('build finished')) {
      type = BuildLogLineType.Headline;
      this.buildStatus.progress = 100;
    } else if ((problem = this.matchGccProblem(text)) !== undefined) {
      type = (problem.severity === BuildLogLineType.Warning)
        ? BuildLogLineType.Warning
        : BuildLogLineType.Error;
      file = {
        uri: new URI(problem.file).withScheme('file'),
        line: problem.line,
        column: problem.column,
      };
      // TODO: disabled shortening of error messages and warnings for now.
      // Make sure it works fine in all possible cases!
      /*
        const functionReference = text.split(':')[1].trim();
        const errorMessage = problem.message.split(' [-W')[0].trim();
        optimizedText = `${functionReference}:\n${errorMessage[0].toUpperCase()}${errorMessage.slice(1)}.`;
      */
    } else if (textLowerCase.includes('error: ') ||
      textLowerCase.includes('] error ') ||
      textLowerCase.includes(' not found') ||
      textLowerCase.includes('Invalid argument') ||
      textLowerCase.includes('no such file or directory') ||
      textLowerCase.includes('undefined reference to') ||
      textLowerCase.includes('undefined symbol') ||
      textLowerCase.includes(' no rule to make target') ||
      textLowerCase.includes(' *** ') ||
      textLowerCase.includes(':(.rodata+') ||
      textLowerCase.endsWith(': undefined')) {
      type = BuildLogLineType.Error;
    } else if (textLowerCase.includes('warning: ') ||
      textLowerCase.endsWith(': no such file or directory')) {
      type = BuildLogLineType.Warning;
    }

    return {
      text: this.replaceFunctionNames(text),
      type,
      file,
      timestamp: Date.now(),
      optimizedText: optimizedText && this.replaceFunctionNames(optimizedText),
    };
  }

  protected matchGccProblem(message: string): GccMatchedProblem | undefined {
    const regEx = /^(.*):(\d+):(\d+):\s+(?:fatal\s+)?(warning|error):\s+(.*)$/gmi;
    let matchedProblem: GccMatchedProblem | undefined;

    const match = regEx.exec(message);
    if (match) {
      matchedProblem = {
        file: match[1],
        line: parseInt(match[2]),
        column: parseInt(match[3]),
        severity: match[4],
        message: match[5].trim(),
      };
    }

    return matchedProblem;
  }

  // Converts function names Class_function to Class::function
  protected replaceFunctionNames(name: string): string {
    // TODO: Disabled this because we cannot be sure that what we rename is
    // actually a function name. Find a way to make sure it is!
    // return name.replace(/\'([a-zA-Z0-9]*)_([a-zA-Z0-9]*)\'/g, '"$1::$2"');
    return name;
  }

  protected async getMakefileUri(workspaceRootUri: URI, engineCoreUri: URI): Promise<URI> {
    const gameMakefileUri = workspaceRootUri.resolve('makefile');
    let makefileUri = gameMakefileUri;
    if (!(await this.fileService.exists(makefileUri))) {
      const engineMakefileUri = engineCoreUri
        .resolve('lib')
        .resolve('compiler')
        .resolve('make')
        .resolve('makefile-game');
      makefileUri = engineMakefileUri;
      if (!(await this.fileService.exists(makefileUri))) {
        throw new Error(`${nls.localize('vuengine/build/errorCouldNotFindMakefile', 'Error: Could not find a makefile. Tried the following locations:')}\n` +
          `1) ${this.labelProvider.getLongName(gameMakefileUri)}\n` +
          `2) [core]/${this.labelProvider.getLongName(engineMakefileUri)}`);
      }
    }

    return makefileUri;
  }

  async abortBuild(): Promise<void> {
    this.vesProcessService.killProcess(this.buildStatus.processManagerId);
    await this.resetBuildStatus(BuildResult.aborted);
  }

  convertToEnvPath(useWsl: boolean, uri: URI): string {
    const path = uri.path.fsPath();
    let envPath = path
      // replace backslashes with slashes
      .replace(/\\/g, '/')
      // replace drive names
      .replace(/^[a-zA-Z]:\//, function (x): string {
        return `/${x.substring(0, 1).toLowerCase()}/`;
      })
      // remove trailing slashes
      .replace(/\/+$/, '');

    if (useWsl) {
      envPath = `/mnt${envPath}`;
    }

    return envPath;
  }

  protected getThreads(): number {
    return this.cpuInfo?.physicalCores ?? 1;
  }

  // returns affinity mask to use only performance cores
  protected getProcessorAffinityMask(): string {
    let pCoreMask = 'FFFFFFFF';
    const performanceCores = this.cpuInfo?.performanceCores ?? 0;
    if (performanceCores > 0) {
      const maskValue = Math.pow(2, performanceCores) - 1;
      pCoreMask = maskValue.toString(16).toUpperCase();
    }
    return isWindows ? pCoreMask : `0x${pCoreMask}`;
  }

  protected computeProgress(): number {
    // each headline indicates that a new chunk of work is being _started_, not finishing, hence -1
    return clamp(
      Math.floor((this.buildStatus.stepsDone - 1) * 100 / this.buildStatus.stepsTotal),
      0,
      100,
    );
  }

  bytesToMbit(bytes: number): number {
    return bytes / 1024 / 128;
  }

  async doClean(): Promise<void> {
    if (this.isCleaning || this.buildStatus.active) {
      return;
    }

    const buildMode = this.preferenceService.get(VesBuildPreferenceIds.BUILD_MODE) as BuildMode;

    const container = document.createElement('div');
    container.style.width = '376px';

    const areYouSureElement = document.createElement('p');
    areYouSureElement.style.marginBottom = '30px';
    container.appendChild(areYouSureElement);
    areYouSureElement.textContent = nls.localize(
      'vuengine/build/clean/areYouSure',
      'Are you sure you want to delete all cached object files for the {0} build mode?',
      buildMode
    );

    const fullCleanLabel = document.createElement('label');
    container.appendChild(fullCleanLabel);

    const assetsCheckbox = document.createElement('input');
    assetsCheckbox.type = 'checkbox';
    fullCleanLabel.appendChild(assetsCheckbox);

    const assetsCheckboxLabelElement = document.createElement('span');
    fullCleanLabel.appendChild(assetsCheckboxLabelElement);
    assetsCheckboxLabelElement.textContent = nls.localize(
      'vuengine/build/clean/fullClean',
      'Full clean ({0} to toggle)',
      isOSX ? '⌘' : nls.localize('vuengine/ctrl', 'Ctrl')
    );

    const assetsCheckboxExplanationElement = document.createElement('p');
    container.appendChild(assetsCheckboxExplanationElement);
    assetsCheckboxExplanationElement.textContent = nls.localize(
      'vuengine/build/clean/fullCleanExplanation',
      'Checking this will delete the entire build folder, including object files for all build modes and assets. \
Beware! This is usually not necessary and will result in the next build taking longer due to all assets having to be recompiled.'
    );

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Meta') {
        assetsCheckbox.checked = !assetsCheckbox.checked;
      }
    };
    document.addEventListener('keydown', onKeyDown);

    const dialog = new ConfirmDialog({
      title: nls.localize('vuengine/build/commands/clean', 'Clean Build Folder'),
      msg: container,
    });
    const confirmed = await dialog.open();
    if (confirmed) {
      this.clean(assetsCheckbox.checked, buildMode);
    }
    document.removeEventListener('keydown', onKeyDown);
  }

  protected async runCommand(commandName: string): Promise<void> {
    const command = this.commandRegistry.getCommand(commandName);
    if (!command) {
      return this.pushBuildLogLine({
        type: BuildLogLineType.Error,
        text: nls.localize('vuengine/build/couldNotFindCommand', 'Could not find command {0}.', commandName),
        timestamp: Date.now(),
      });
    }

    this.pushBuildLogLine({
      type: BuildLogLineType.Normal,
      text: nls.localize('vuengine/build/runningCommandX', 'Running command "{0}"...', command?.label) + ' ',
      timestamp: Date.now(),
    });

    await this.commandService.executeCommand(commandName);

    this.appendBuildLogLine({
      text: nls.localize('vuengine/build/completed', 'completed.'),
      timestamp: Date.now(),
    });
  }

  protected async runTask(taskName: string): Promise<void> {
    await this.workspaceService.ready;
    const workspaceRootUri = this.workspaceService.tryGetRoots()[0]?.resource;

    const taskInfo = await this.taskService.runWorkspaceTask(this.taskService.startUserAction(), workspaceRootUri?.toString(), taskName);

    if (!taskInfo) {
      return this.pushBuildLogLine({
        type: BuildLogLineType.Error,
        text: nls.localize('vuengine/build/couldNotRunTask', 'Could not run task {0}.', taskName),
        timestamp: Date.now(),
      });
    }

    this.pushBuildLogLine({
      type: BuildLogLineType.Normal,
      text: nls.localize('vuengine/build/runningTaskX', 'Running task "{0}"...', taskName) + ' ',
      timestamp: Date.now(),
    });

    const getExitCodePromise: Promise<TaskEndedInfo> = this.taskService.getExitCode(taskInfo.taskId).then(result =>
      ({ taskEndedType: TaskEndedTypes.TaskExited, value: result }));
    const isBackgroundTaskEndedPromise: Promise<TaskEndedInfo> = this.taskService.isBackgroundTaskEnded(taskInfo.taskId).then(result =>
      ({ taskEndedType: TaskEndedTypes.BackgroundTaskEnded, value: result }));

    // After start running the task, we wait for the task process to exit and if it is a background task, we also wait for a feedback
    // that a background task is active, as soon as one of the promises fulfills, we can continue and analyze the results.
    const taskEndedInfo: TaskEndedInfo = await Promise.race([getExitCodePromise, isBackgroundTaskEndedPromise]);

    if (taskEndedInfo.taskEndedType === TaskEndedTypes.BackgroundTaskEnded && taskEndedInfo.value) {
      return this.appendBuildLogLine({
        text: nls.localize('vuengine/build/completed', 'completed.'),
        timestamp: Date.now(),
      });
    }
    if (taskEndedInfo.taskEndedType === TaskEndedTypes.TaskExited && taskEndedInfo.value === 0) {
      return this.appendBuildLogLine({
        text: nls.localize('vuengine/build/completed', 'completed.'),
        timestamp: Date.now(),
      });
    } else if (taskEndedInfo.taskEndedType === TaskEndedTypes.TaskExited && taskEndedInfo.value !== undefined) {
      return this.appendBuildLogLine({
        type: BuildLogLineType.Error,
        text: nls.localize('vuengine/build/terminatedWithExitCode', 'terminated with exit code {1}.', taskEndedInfo.value),
        timestamp: Date.now(),
      });
    } else {
      const signal = await this.taskService.getTerminateSignal(taskInfo.taskId);
      if (signal !== undefined) {
        return this.appendBuildLogLine({
          type: BuildLogLineType.Error,
          text: nls.localize('vuengine/build/terminatedBySignal', 'terminated by signal {1}.', signal),
          timestamp: Date.now(),
        });
      } else {
        return this.appendBuildLogLine({
          type: BuildLogLineType.Error,
          text: nls.localize('vuengine/build/terminatedForUnknownReason', 'terminated for unknown reason.'),
          timestamp: Date.now(),
        });
      }
    }
  }

  protected async runTasks(tasks: Array<PrePostBuildTask>): Promise<void> {
    let completed = 0;

    if (!Array.isArray(tasks)) {
      return this.pushBuildLogLine({
        type: BuildLogLineType.Error,
        text: nls.localize('vuengine/build/malformedPreferenceNotAnArray', 'Malformed preference: not an array.'),
        timestamp: Date.now(),
      });
    }

    for (const task of tasks) {
      if (!task.name) {
        return this.pushBuildLogLine({
          type: BuildLogLineType.Error,
          text: nls.localize('vuengine/build/malformedPreferenceMissingTaskName', 'Malformed preference: missing task name.'),
          timestamp: Date.now(),
        });
      }
      if (!task.type) {
        return this.pushBuildLogLine({
          type: BuildLogLineType.Error,
          text: nls.localize('vuengine/build/malformedPreferenceMissingTaskType', 'Malformed preference: missing type for task {0}.', task.name),
          timestamp: Date.now(),
        });
      }

      switch (task.type.toLowerCase()) {
        case PrePostBuildTaskType.Task:
          await this.runTask(task.name);
          completed++;
          break;
        case PrePostBuildTaskType.Command:
          await this.runCommand(task.name);
          completed++;
          break;
      }
    }

    if (!completed) {
      this.pushBuildLogLine({
        type: BuildLogLineType.Normal,
        text: nls.localize('vuengine/build/noTasksFound', 'No tasks found.'),
        timestamp: Date.now(),
      });
    }
  }

  protected async runPreBuildTasks(): Promise<void> {
    this.buildStatus = {
      ...this.buildStatus,
      step: nls.localize('vuengine/build/preBuildTasks', 'Pre-build tasks'),
    };
    this.pushBuildLogLine({
      type: BuildLogLineType.Headline,
      text: nls.localize('vuengine/build/preBuildTasks', 'Pre-build tasks'),
      timestamp: Date.now(),
    });

    const tasks = this.preferenceService.get(VesBuildPreferenceIds.PRE_BUILD_TASKS, []) as Array<PrePostBuildTask>;
    await this.runTasks(tasks);

    this.pushBuildLogLine({
      type: BuildLogLineType.Normal,
      text: '',
      timestamp: Date.now(),
    });
  }

  // Runs a command in WSL and resolves when it exits, with its output. Listeners are attached before
  // the launch (a quick process could otherwise exit before anyone listens) and removed afterwards.
  protected async runInWsl(args: string[]): Promise<{ code: number | undefined, output: string }> {
    let processManagerId: number | undefined;
    let output = '';
    const exits = new Map<number, number | undefined>();
    let onExit: ((code: number | undefined) => void) | undefined;

    const exitListener = this.vesProcessWatcher.onDidExitProcess(({ pId, event }) => {
      if (processManagerId === undefined) {
        exits.set(pId, event.code);
      } else if (pId === processManagerId) {
        onExit?.(event.code);
      }
    });
    const outputListener = this.vesProcessWatcher.onDidReceiveOutputStreamData(({ pId, data }) => {
      if (pId === processManagerId) {
        output += data;
      }
    });

    try {
      const exited = new Promise<number | undefined>(resolve => onExit = resolve);
      ({ processManagerId } = await this.vesProcessService.launchProcess(VesProcessType.Raw, { command: 'wsl.exe', args }));
      const code = exits.has(processManagerId) ? exits.get(processManagerId) : await exited;
      return { code, output };
    } finally {
      exitListener.dispose();
      outputListener.dispose();
    }
  }

  protected isWslBuild(): boolean {
    const useWsl = this.preferenceService.get(VesBuildPreferenceIds.USE_WSL) as boolean;
    return isWindows && useWsl && this.vesCommonService.isWslInstalled;
  }

  // The project's folder inside WSL, where its build folder lives for WSL builds
  protected async getWslProjectPath(): Promise<string | undefined> {
    await this.workspaceService.ready;
    const workspaceRootUri = this.workspaceService.tryGetRoots()[0]?.resource;
    if (!workspaceRootUri) {
      return undefined;
    }

    const projectPath = this.convertToEnvPath(true, workspaceRootUri);
    return `${WSL_PROJECTS_PATH}${projectPath.replace(/[/\\]+$/, '').split(/[/\\]/).pop()}`;
  }

  /**
   * For WSL builds, deletes files or folders of the build folder inside WSL, which is where it lives (only
   * the outputs Studio uses are copied back to Windows). Paths are relative to the project, e.g.
   * "build/libI18n.a"; shell wildcards work. Does nothing for other builds.
   */
  async deleteInWslBuild(relativePaths: string[]): Promise<void> {
    const wslProjectPath = this.isWslBuild() && relativePaths.length > 0 ? await this.getWslProjectPath() : undefined;
    if (!wslProjectPath) {
      return;
    }

    await this.runInWsl(['rm', '-rf', ...relativePaths.map(p => `${wslProjectPath}/${p.replace(/^\/+/, '')}`)]);
  }

  // filters: rsync --include/--exclude rules, applied before everything else (the first matching rule wins)
  protected async rsyncToWsl(from: string, to: string, label: string, protect: string[] = [], filters: string[] = []): Promise<void> {
    const started = Date.now();
    this.pushBuildLogLine({
      type: BuildLogLineType.Normal,
      text: `${label}...`,
      timestamp: Date.now(),
    });

    await this.runInWsl(['mkdir', '-p', to]);

    const { code, output } = await this.runInWsl([
      'rsync',
      // r: recursive, t: preserve times. Changes are detected by size and modification time (not by
      // checksumming every file on both sides, which reads all of them through the slow /mnt/c bridge on
      // every build). NTFS and Linux store times differently: allow a second of difference.
      '-rt',
      '--modify-window=1',
      '--delete',
      '--force',
      '--stats',
      ...filters,
      // Folders of the destination that this sync must neither touch nor delete
      ...protect.map(folder => `--exclude=/${folder}/`),
      // Exclude version control
      '--exclude=.git*',
      // Exclude images/media
      '--exclude=*.jpg',
      '--exclude=*.jpeg',
      '--exclude=*.png',
      '--exclude=*.gif',
      '--exclude=*.svg',
      '--exclude=*.mp3',
      '--exclude=*.wav',
      '--exclude=*.mp4',
      // Exclude web/compiled assets
      '--exclude=*.html',
      '--exclude=*.css',
      from,
      to,
    ]);

    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const files = /Number of regular files transferred:\s*([\d,.]+)/.exec(output)?.[1];
    const deleted = /Number of deleted files:\s*([\d,.]+)/.exec(output)?.[1];
    const size = /Total transferred file size:\s*([\d,.]+\S*) bytes/.exec(output)?.[1];
    const stats = [
      files !== undefined ? `${files} files copied` : undefined,
      size !== undefined ? `${size} bytes` : undefined,
      deleted !== undefined ? `${deleted} deleted` : undefined,
    ].filter(Boolean).join(', ');
    this.pushBuildLogLine({
      type: code === 0 ? BuildLogLineType.Normal : BuildLogLineType.Error,
      text: code === 0
        ? `${label}: done in ${seconds} s${stats ? ` (${stats})` : ''}`
        : `${label}: rsync failed (exit code ${code})${output.trim() ? `: ${output.trim()}` : ''}`,
      timestamp: Date.now(),
    });

    if (code !== 0) {
      throw new Error(`${label}: rsync failed`);
    }
  };

  protected async preBuildSyncWsl(): Promise<void> {
    const useWsl = this.preferenceService.get(VesBuildPreferenceIds.USE_WSL) as boolean;
    if (!isWindows || !useWsl || !this.vesCommonService.isWslInstalled) {
      return;
    }

    await this.workspaceService.ready;
    const workspaceRootUri = this.workspaceService.tryGetRoots()[0]?.resource;
    if (!workspaceRootUri) {
      throw new Error;
    }

    this.buildStatus = {
      ...this.buildStatus,
      step: nls.localize('vuengine/build/syncingWsl', 'Syncing WSL'),
    };
    this.pushBuildLogLine({
      type: BuildLogLineType.Headline,
      text: nls.localize('vuengine/build/syncingWsl', 'Syncing WSL'),
      timestamp: Date.now(),
    });

    const engineUri = await this.vesBuildPathsService.getEngineUri();
    const enginePath = this.convertToEnvPath(true, engineUri);
    const userPluginsUri = await this.vesPluginsPathsService.getUserPluginsUri();
    const separateUserPlugins = await this.fileService.exists(userPluginsUri) && !engineUri.isEqualOrParent(userPluginsUri);

    // Projects and separate user plugins are synced to folders inside the WSL engine folder (see
    // ves-build-types.ts): the engine sync must not delete them, or every build would copy them in full again
    // (and lose the project's build folder in WSL)
    const wslFoldersOutsideEngine = [
      WSL_PROJECTS_PATH.replace(WSL_ENGINE_BASE_PATH, '').replace(/\/+$/, ''),
      ...(separateUserPlugins ? [WSL_USER_PLUGINS_PATH.replace(WSL_ENGINE_BASE_PATH, '').replace(/\/+$/, '')] : []),
    ];
    // Only the engine plugins the project uses (and their dependencies): checking every file of every plugin
    // through the WSL bridge takes long even when nothing changed. Others already in WSL are left alone.
    const usedEnginePlugins = this.vesPluginsService.getActualUsedPluginNames()
      .filter(plugin => plugin.startsWith('vuengine//'))
      .map(plugin => plugin.substring('vuengine//'.length).replace(/\/+$/, ''));
    const pluginFolders = new Set<string>();
    usedEnginePlugins.forEach(plugin => plugin.split('/').slice(0, -1).forEach((_, i, parts) => pluginFolders.add(parts.slice(0, i + 1).join('/'))));
    const pluginFilters = usedEnginePlugins.length === 0 ? [] : [
      '--include=/plugins/',
      ...[...pluginFolders].map(folder => `--include=/plugins/${folder}/`),
      ...usedEnginePlugins.map(plugin => `--include=/plugins/${plugin}/***`),
      '--exclude=/plugins/**',
    ];

    await this.rsyncToWsl(
      enginePath + '/', WSL_ENGINE_BASE_PATH, nls.localize('vuengine/build/syncingEngineToWsl', 'Syncing engine to WSL'), wslFoldersOutsideEngine, pluginFilters
    );

    const projectPath = this.convertToEnvPath(true, workspaceRootUri);
    const realtiveProjectPath = projectPath.replace(/[/\\]+$/, '').split(/[/\\]/).pop();
    // The build folder lives in WSL: the project sync neither copies nor deletes it. Studio's own changes to
    // it (cleaning, deleting objects) are made there too (see deleteInWslBuild).
    await this.rsyncToWsl(
      projectPath + '/', `${WSL_PROJECTS_PATH}${realtiveProjectPath}/`, nls.localize('vuengine/build/syncingProjectToWsl', 'Syncing project to WSL'), ['build']
    );

    if (separateUserPlugins) {
      const userPluginsPath = this.convertToEnvPath(true, userPluginsUri);
      await this.rsyncToWsl(
        userPluginsPath + '/', WSL_USER_PLUGINS_PATH, nls.localize('vuengine/build/syncingUserPluginsToWsl', 'Syncing user plugins to WSL')
      );
    }
  }

  protected async postBuildSyncWsl(): Promise<void> {
    const useWsl = this.preferenceService.get(VesBuildPreferenceIds.USE_WSL) as boolean;
    if (!isWindows || !useWsl || !this.vesCommonService.isWslInstalled) {
      return;
    }

    await this.workspaceService.ready;
    const workspaceRootUri = this.workspaceService.tryGetRoots()[0]?.resource;
    if (!workspaceRootUri) {
      throw new Error;
    }

    this.pushBuildLogLine({
      type: BuildLogLineType.Normal,
      text: '',
      timestamp: Date.now(),
    });

    this.buildStatus = {
      ...this.buildStatus,
      step: nls.localize('vuengine/build/syncingWsl', 'Syncing WSL'),
    };
    this.pushBuildLogLine({
      type: BuildLogLineType.Headline,
      text: nls.localize('vuengine/build/syncingWsl', 'Syncing WSL'),
      timestamp: Date.now(),
    });

    const projectPath = this.convertToEnvPath(true, workspaceRootUri);
    const realtiveProjectPath = projectPath.replace(/[/\\]+$/, '').split(/[/\\]/).pop();
    const projectBuildPath = this.convertToEnvPath(true, workspaceRootUri.resolve('build'));
    // Only what Studio uses: the files directly in build/ and build/working/ (ROMs, map, elf, section dumps,
    // libraries) and the libraries folder; not the thousands of objects, transpiled files and dependency files.
    // The build archive only exists on Windows.
    await this.rsyncToWsl(
      `${WSL_PROJECTS_PATH}${realtiveProjectPath}/build/`, `${projectBuildPath}/`, nls.localize('vuengine/build/syncingBuildFromWsl', 'Syncing build back from WSL'),
      ['archive'], ['--include=/working/', '--include=/working/libraries/***', '--exclude=/working/*/']
    );
  }

  protected async runPostBuildTasks(): Promise<void> {
    this.buildStatus = {
      ...this.buildStatus,
      step: nls.localize('vuengine/build/postBuildTasks', 'Post-build tasks'),
    };
    this.pushBuildLogLine({
      type: BuildLogLineType.Normal,
      text: '',
      timestamp: Date.now(),
    });

    this.pushBuildLogLine({
      type: BuildLogLineType.Headline,
      text: nls.localize('vuengine/build/postBuildTasks', 'Post-build tasks'),
      timestamp: Date.now(),
    });

    const tasks = this.preferenceService.get(VesBuildPreferenceIds.POST_BUILD_TASKS, []) as Array<PrePostBuildTask>;
    await this.runTasks(tasks);

    this.buildStatus = {
      ...this.buildStatus,
      step: BuildResult.done,
    };
  }

  async buildModeQuickPick(buildMode?: BuildMode): Promise<void> {
    const currentBuildMode = this.preferenceService.get(VesBuildPreferenceIds.BUILD_MODE) as BuildMode;

    const quickPickOptions: QuickPickOptions<QuickPickItem> = {
      title: nls.localize('vuengine/build/setBuildModeTitle', 'Set Build Mode'),
      placeholder: nls.localize('vuengine/build/setBuildModePlaceholder', 'Select which mode to build in'),
    };

    const buildTypes: QuickPickItem[] = [
      {
        label: BuildMode.Shipping,
        description: BUILD_MODE_DESCRIPTIONS[BuildMode.Shipping],
        iconClasses: ['codicon', (BuildMode.Shipping === currentBuildMode) ? 'codicon-pass-filled' : 'codicon-circle-large'],
      },
      {
        label: BuildMode.Release,
        description: BUILD_MODE_DESCRIPTIONS[BuildMode.Release],
        iconClasses: ['codicon', (BuildMode.Release === currentBuildMode) ? 'codicon-pass-filled' : 'codicon-circle-large'],
      },
      {
        label: BuildMode.Beta,
        description: BUILD_MODE_DESCRIPTIONS[BuildMode.Beta],
        iconClasses: ['codicon', (BuildMode.Beta === currentBuildMode) ? 'codicon-pass-filled' : 'codicon-circle-large'],
      },
      {
        label: BuildMode.Tools,
        description: BUILD_MODE_DESCRIPTIONS[BuildMode.Tools],
        iconClasses: ['codicon', (BuildMode.Tools === currentBuildMode) ? 'codicon-pass-filled' : 'codicon-circle-large'],
      },
      {
        label: BuildMode.Debug,
        description: BUILD_MODE_DESCRIPTIONS[BuildMode.Debug],
        iconClasses: ['codicon', (BuildMode.Debug === currentBuildMode) ? 'codicon-pass-filled' : 'codicon-circle-large'],
      }
    ];

    const selection = await this.quickPickService.show<QuickPickItem>(buildTypes, quickPickOptions);
    if (!selection) {
      return;
    }
    this.setBuildMode(selection.label as BuildMode);
  }

  getBuildMode(): BuildMode {
    return this.preferenceService.get(VesBuildPreferenceIds.BUILD_MODE) as BuildMode;
  }

  async setBuildMode(buildMode: BuildMode): Promise<void> {
    await this.preferenceService.set(VesBuildPreferenceIds.BUILD_MODE, buildMode, PreferenceScope.User);
  }

  async getDefaultRomUri(): Promise<URI> {
    await this.workspaceService.ready;
    const workspaceRootUri = this.workspaceService.tryGetRoots()[0]?.resource;
    if (!workspaceRootUri) {
      return new URI();
    }

    return workspaceRootUri
      ? workspaceRootUri
        .resolve('build')
        .resolve('output.vb')
      : new URI;
  }

  async getBuildModeRomUri(buildMode: BuildMode): Promise<URI> {
    await this.workspaceService.ready;
    const workspaceRootUri = this.workspaceService.tryGetRoots()[0]?.resource;
    if (!workspaceRootUri) {
      return new URI();
    }

    return workspaceRootUri
      .resolve('build')
      .resolve('working')
      .resolve(`output-${buildMode.toLowerCase()}.vb`);
  }

  async getBuildArchiveUri(): Promise<URI | false> {
    await this.workspaceService.ready;
    const workspaceRootUri = this.workspaceService.tryGetRoots()[0]?.resource;
    if (!workspaceRootUri) {
      return false;
    }

    return workspaceRootUri
      .resolve('build')
      .resolve('archive');
  }

  async getBuildArchiveFiles(): Promise<string[]> {
    const archiveFolderUri = await this.getBuildArchiveUri();
    if (!archiveFolderUri) {
      return [];
    }
    return window.electronVesCore.findFiles(archiveFolderUri.path.fsPath(), '*.vb')
      .sort((a, b) => a.localeCompare(b));
  }

  getTotalMemoryPoolsSize(): number {
    const gameConfig = this.vesProjectService.getProjectDataItemById(ProjectContributor.Project, 'GameConfig') as GameConfigData;
    if (gameConfig === undefined) {
      return 0;
    }

    return (gameConfig.engine.memoryPools?.pools ?? []).reduce(
      (accumulator, pool) => accumulator + pool.size * pool.objects,
      0,
    );
  }

  getBuildArchiveFileDate(filename: string): Date {
    const ts = filename.slice(-18).substring(0, 15);
    const fileDate = new Date();
    fileDate.setFullYear(parseInt(ts.substring(0, 4)));
    fileDate.setMonth(parseInt(ts.substring(4, 6)) - 1);
    fileDate.setDate(parseInt(ts.substring(6, 8)));
    fileDate.setHours(parseInt(ts.substring(9, 11)));
    fileDate.setMinutes(parseInt(ts.substring(11, 13)));
    fileDate.setSeconds(parseInt(ts.substring(13, 15)));

    return fileDate;
  }

  protected async copyToBuildArchive(): Promise<void> {
    const buildArchiveEnabled = this.preferenceService.get(VesBuildPreferenceIds.BUILD_ARCHIVE_ENABLE) as boolean;
    if (!buildArchiveEnabled) {
      return;
    }

    const archiveFolderUri = await this.getBuildArchiveUri();
    if (!archiveFolderUri) {
      return;
    }

    const archiveFolderExists = await this.fileService.exists(archiveFolderUri);
    if (!archiveFolderExists) {
      // create archive folder if it does not exist
      await this.fileService.createFolder(archiveFolderUri);
    } else {
      // delete all files older than x days, if a retention period is set
      const retentionDays = this.preferenceService.get(VesBuildPreferenceIds.BUILD_ARCHIVE_RETENTION) as number;
      if (retentionDays > 0) {
        const archivedRomFiles = await this.getBuildArchiveFiles();
        Promise.all(archivedRomFiles.map(async f => {
          const currentDate = new Date();
          const fileDate = this.getBuildArchiveFileDate(f);
          // @ts-ignore
          const diffTime = Math.abs(currentDate - fileDate);
          const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));
          if (diffDays > retentionDays) {
            const deleteUri = archiveFolderUri.resolve(f);
            await this.fileService.delete(deleteUri);
          }
        }));
      }
    }

    // build timestamp
    const buildArchiveFrequency = this.preferenceService.get(VesBuildPreferenceIds.BUILD_ARCHIVE_FREQUENCY) as BuildArchiveFrequency;
    const now = new Date();
    const year = now.getFullYear();
    const month = (now.getMonth() + 1).toString().padStart(2, '0');
    const day = now.getDate().toString().padStart(2, '0');
    const hour = buildArchiveFrequency === BuildArchiveFrequency.DAY
      ? '00'
      : now.getHours().toString().padStart(2, '0');
    const minutes = buildArchiveFrequency === BuildArchiveFrequency.DAY || buildArchiveFrequency === BuildArchiveFrequency.HOUR
      ? '00'
      : now.getMinutes().toString().padStart(2, '0');
    const seconds = buildArchiveFrequency === BuildArchiveFrequency.DAY || buildArchiveFrequency === BuildArchiveFrequency.HOUR
      ? '00'
      : now.getSeconds().toString().padStart(2, '0');
    const timestamp = `${year}${month}${day}-${hour}${minutes}${seconds}`;

    // store rom in archive folder
    const buildMode = this.preferenceService.get(VesBuildPreferenceIds.BUILD_MODE) as BuildMode;
    const archiveRomUri = archiveFolderUri
      .resolve(`output-${buildMode.toLowerCase()}-${timestamp}.vb`);

    const modeRomUri = await this.getBuildModeRomUri(buildMode);

    await this.fileService.copy(modeRomUri, archiveRomUri, { overwrite: true });
  }

async clean(full: boolean, buildMode: BuildMode): Promise<void> {
    this.isCleaning = true;
    const buildPathUri = await this.getBuildPathUri();

    if (full) {
      if (await this.fileService.exists(buildPathUri)) {
        if (await this.fileService.exists(buildPathUri)) {
          const files = await this.fileService.resolve(buildPathUri);
          if (files.children) {
            await this.deleteLibraryFiles();
            await Promise.all(files.children.map(async child => {
              if (child.isDirectory && child.name !== 'archive') {
                await this.fileService.delete(child.resource, { recursive: true });
              }
            }));
          }
        }
      }
    } else {
      const buildPathModeUri = await this.getBuildPathUri(buildMode);
      if (await this.fileService.exists(buildPathModeUri)) {
        await this.fileService.delete(buildPathModeUri, { recursive: true });
      }

      await this.deleteLibraryFiles();
    }

    // The same in WSL, where the build folder lives for WSL builds
    if (this.isWslBuild()) {
      const wslProjectPath = await this.getWslProjectPath();
      if (wslProjectPath) {
        if (full) {
          await this.runInWsl(['find', `${wslProjectPath}/build`, '-mindepth', '1', '-maxdepth', '1', '-type', 'd', '!', '-name', 'archive', '-exec', 'rm', '-rf', '{}', '+']);
        } else {
          await this.deleteInWslBuild([`build/working/objects/${buildMode.toLowerCase()}`]);
        }

        await this.deleteInWslBuild(['build/*.a']);
      }
    }

    this.isCleaning = false;

    if (this.isQueued) {
      this.isQueued = false;
      this.commandService.executeCommand(VesBuildCommands.BUILD.id, true);
    }
  }

  // removes build cache for core to force rebuild
  /*
  async cleanCore(): Promise<void> {
    const roots = this.workspaceService.tryGetRoots();
    const workspaceRootUri = roots[0].resource;
    const buildFolderUri = workspaceRootUri.resolve('build');
    const buildFolderWorkingUri = buildFolderUri.resolve('working');

    const toDelete = [
      buildFolderUri.resolve('libcore.a'),
      buildFolderWorkingUri.resolve('assets').resolve('core').resolve('hashes'),
    ];

    Object.values(BuildMode).forEach(bm => {
      toDelete.push(buildFolderWorkingUri
        .resolve('libraries')
        .resolve(bm.toLowerCase())
        .resolve(`libcore-${bm.toLowerCase()}.a`));
      toDelete.push(buildFolderWorkingUri
        .resolve('objects')
        .resolve(bm.toLowerCase())
        .resolve('hashes'));
    });

    await Promise.all(toDelete.map(async u => {
      if (await this.fileService.exists(u)) {
        await this.fileService.delete(u, {
          recursive: true
        });
      }
    }));
  }
  */

  protected async deleteLibraryFiles(): Promise<void> {
    const buildPathUri = await this.getBuildPathUri();
    if (await this.fileService.exists(buildPathUri)) {
      const files = await this.fileService.resolve(buildPathUri);
      if (files.children) {
        await Promise.all(files.children.map(async child => {
          if (child.name.endsWith('.a')) {
            await this.fileService.delete(child.resource);
          }
        }));
      }
    }
  }

  protected getLastBuildModeStorageKey(): string {
    const workspaceRoot = this.workspaceService.tryGetRoots()[0];
    const workspacePath = workspaceRoot ? `/${workspaceRoot.resource.path}` : '';
    return `ves-last-build-mode${workspacePath}`;
  }

  protected getLastBuildTotalMemoryPoolsSizeStorageKey(): string {
    const workspaceRoot = this.workspaceService.tryGetRoots()[0];
    const workspacePath = workspaceRoot ? `/${workspaceRoot.resource.path}` : '';
    return `ves-last-build-total-memory-pools-size${workspacePath}`;
  }
}
