'use strict';

import assert from 'assert';
import * as childProcess from 'child_process';
import {
  Platform,
  PluginTestingFramework,
  ProjectManager,
  ServerUtil,
  setupTestRunScenario,
  setupUpdateScenario,
  TestBuilder,
  TestConfig,
  TestUtil,
} from 'code-push-plugin-testing-framework';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';

import { codeSigningPublicKey, setupTamperedSignatureUpdateScenario, signAndRecordUpdateArchive } from './codesign.mts';

// Used in test/template/app.json to avoid duplicating the PEM fixture in two places (ios and android plugin config).
const CODE_SIGNING_PUBLIC_KEY_PLACEHOLDER = '{{CODE_SIGNING_PUBLIC_KEY}}';

function ensureAndroidCleartextTraffic(androidManifestPath: string): void {
  const androidManifestContents = fs.readFileSync(androidManifestPath, 'utf8');

  if (androidManifestContents.includes('android:usesCleartextTraffic="true"')) {
    return;
  }

  let nextContents = androidManifestContents;

  if (androidManifestContents.includes('android:usesCleartextTraffic="false"')) {
    nextContents = androidManifestContents.replace(
      'android:usesCleartextTraffic="false"',
      'android:usesCleartextTraffic="true"',
    );
  } else if (/<application\b/.test(androidManifestContents)) {
    nextContents = androidManifestContents.replace(
      /<application\b/,
      '<application android:usesCleartextTraffic="true"',
    );
  } else {
    throw new Error(`Could not find <application> tag in AndroidManifest.xml: ${androidManifestPath}`);
  }

  if (nextContents !== androidManifestContents) {
    fs.writeFileSync(androidManifestPath, nextContents, 'utf8');
  }
}

async function setPlistStringValue(plistPath: string, key: string, value: string): Promise<void> {
  await promisify(childProcess.execFile)('plutil', ['-replace', key, '-string', value, plistPath]);
}

async function setPlistBoolValue(plistPath: string, key: string, value: boolean): Promise<void> {
  await promisify(childProcess.execFile)('plutil', ['-replace', key, '-bool', String(value), plistPath]);
}

/**
 * Returns a " --platform <ios|android>" flag for `expo prebuild` when exactly one platform is
 * under test in this mocha run, so prebuild only regenerates that platform's native project
 * instead of defaulting to "all". Falls back to no flag (i.e. "all") if both/neither are active.
 */
function getExpoPrebuildPlatformFlag(): string {
  const ios = TestUtil.readMochaCommandLineFlag('--ios');
  const android = TestUtil.readMochaCommandLineFlag('--android');
  if (ios && !android) return ' --platform ios';
  if (android && !ios) return ' --platform android';
  return '';
}

async function installExpoBundleTooling(projectPath: string): Promise<void> {
  const packageJsonPath = path.join(projectPath, 'package.json');
  const packageJsonContents = fs.readFileSync(packageJsonPath, 'utf8');
  const packageJson = JSON.parse(packageJsonContents);
  const reactNativeVersion = packageJson.dependencies && packageJson.dependencies['react-native'];

  if (!reactNativeVersion) {
    throw new Error(`Could not determine react-native version from ${packageJsonPath}`);
  }

  // Expo doesn't depend on @react-native-community/cli itself, but react-native-xcode.sh's
  // bundling step shells out to react-native's own cli.js, which requires it to be present
  // as a devDependency (used later both for the fast-path iOS rebuild and for update bundling).
  await TestUtil.getProcessOutput(
    `npm install --save-dev @react-native/metro-config@${reactNativeVersion} @react-native-community/cli`,
    { cwd: projectPath, noLogStdOut: true },
  );
}

/**
 * The app can send the messages before the resume relaunches it (e.g. it restarts in the background).
 * Waiting only for the messages leaves the relaunch pending, and it then starts a stray app during the next test.
 * This is also true when the messages fail, so this waits for the resume to settle in both cases.
 */
async function resumeApplicationAndExpectTestMessages(
  targetPlatform: Platform.IPlatform,
  expectedMessages: (string | ServerUtil.AppMessage)[],
  delayBeforeResumingMs?: number,
): Promise<void> {
  const [messages] = await Promise.allSettled([
    ServerUtil.expectTestMessages(expectedMessages),
    targetPlatform.getEmulatorManager().resumeApplication(TestConfig.TestNamespace, delayBeforeResumingMs),
  ]);
  if (messages.status === 'rejected') {
    throw messages.reason;
  }
}

//////////////////////////////////////////////////////////////////////////////////////////
// Create the platforms to run the tests on.

/** Body of the test-message requests that the test app posts back to the mock server. */
interface TestMessageRequest {
  message: string;
  args: Array<Record<string, unknown> | null>;
}

/** The part of the update_check request that the tests inspect. */
interface UpdateCheckRequest {
  query: Record<string, string>;
}

interface RNPlatform {
  /**
   * Returns the name of the bundle to be created for this platform.
   */
  getBundleName(): string;

  /**
   * Returns whether or not this platform supports diffs.
   */
  isDiffsSupported(): boolean;

  /**
   * Returns the path to the binary of the given project on this platform.
   */
  getBinaryPath(projectDirectory: string): string;

  /**
   * Installs the platform on the given project.
   */
  installPlatform(projectDirectory: string): Promise<void>;

  /**
   * Installs the binary of the given project on this platform.
   */
  installApp(projectDirectory: string): Promise<void>;

  /**
   * Builds the binary of the project on this platform.
   */
  buildApp(projectDirectory: string): Promise<void>;

  /**
   * Whether `prepareEmulatorForTest` already wipes all app data, so an unchanged binary can stay installed between tests.
   */
  canReuseInstalledApp(): boolean;
}

class RNAndroid extends Platform.Android implements RNPlatform {
  constructor() {
    super(new Platform.AndroidEmulatorManager());
  }

  /**
   * Returns the name of the bundle to be created for this platform.
   */
  getBundleName(): string {
    return 'index.android.bundle';
  }

  /**
   * Returns whether or not this platform supports diffs.
   */
  isDiffsSupported(): boolean {
    return false;
  }

  /**
   * Returns the path to the binary of the given project on this platform.
   */
  getBinaryPath(projectDirectory: string): string {
    return path.join(
      projectDirectory,
      TestConfig.TestAppName,
      'android',
      'app',
      'build',
      'outputs',
      'apk',
      'release',
      'app-release.apk',
    );
  }

  /**
   * Installs the platform on the given project.
   */
  async installPlatform(projectDirectory: string): Promise<void> {
    const innerprojectDirectory: string = path.join(projectDirectory, TestConfig.TestAppName);
    const AndroidManifest = path.join(innerprojectDirectory, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');

    if (TestConfig.isExpoApp) {
      const androidMainActivityPath = path.join(
        innerprojectDirectory,
        'android',
        'app',
        'src',
        'main',
        'java',
        'com',
        'testcodepush',
        'MainActivity.kt',
      );

      // we use hard-coded deployment key and server url in app.json
      TestUtil.replaceString(androidMainActivityPath, '"main"', `"${TestConfig.TestAppName}"`);
      ensureAndroidCleartextTraffic(AndroidManifest);
      return;
    }

    const gradleContent = path
      .join(innerprojectDirectory, 'node_modules', '@bitrise/code-push-sdk', 'android', 'codepush.gradle')
      .replace(/\\/g, '/');

    //// Set up gradle to build CodePush with the app
    // Add CodePush to android/app/build.gradle
    const buildGradle = path.join(innerprojectDirectory, 'android', 'app', 'build.gradle');

    TestUtil.replaceString(
      buildGradle,
      'apply plugin: "com.facebook.react"',
      `apply plugin: "com.facebook.react"\napply from: "${gradleContent}"`,
    );

    //// Set the app version to 1.0.0 instead of 1.0
    // Set the app version to 1.0.0 in android/app/build.gradle
    TestUtil.replaceString(buildGradle, 'versionName "1.0"', 'versionName "1.0.0"');
    // Set the app version to 1.0.0 in AndroidManifest.xml
    TestUtil.replaceString(
      path.join(innerprojectDirectory, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'),
      'android:versionName="1.0"',
      'android:versionName="1.0.0"',
    );

    //// Build the release APK with R8 and resource shrinking, like a production app.
    // The SDK looks up some resources by name (Resources.getIdentifier), which the shrinker cannot trace.
    // Without a keep rule shipped by the SDK, they are removed and the tests fail.
    TestUtil.replaceString(
      buildGradle,
      'def enableProguardInReleaseBuilds = false',
      'def enableProguardInReleaseBuilds = true',
    );
    TestUtil.replaceString(
      buildGradle,
      'minifyEnabled enableProguardInReleaseBuilds',
      'minifyEnabled enableProguardInReleaseBuilds\n            shrinkResources true',
    );

    //// Replace the MainApplication.java with the correct server url and deployment key
    const string = path.join(innerprojectDirectory, 'android', 'app', 'src', 'main', 'res', 'values', 'strings.xml');
    TestUtil.replaceString(string, TestUtil.SERVER_URL_PLACEHOLDER, this.getServerUrl());
    TestUtil.replaceString(string, TestUtil.ANDROID_KEY_PLACEHOLDER, this.getDefaultDeploymentKey());
    TestUtil.replaceString(
      string,
      '</resources>',
      `<string moduleConfig="true" name="CodePushPublicKey">${codeSigningPublicKey}</string>\n</resources>`,
    );
    TestUtil.replaceString(AndroidManifest, '\\${usesCleartextTraffic}', 'true');
  }

  /**
   * Installs the binary of the given project on this platform.
   */
  async installApp(projectDirectory: string): Promise<void> {
    const androidDirectory: string = path.join(projectDirectory, TestConfig.TestAppName, 'android');
    await TestUtil.getProcessOutput(`adb install -r ${this.getBinaryPath(projectDirectory)}`, {
      cwd: androidDirectory,
    });
  }

  /**
   * Builds the binary of the project on this platform.
   */
  async buildApp(projectDirectory: string): Promise<void> {
    // In order to run on Android without the package manager, we must create a release APK and then sign it with the debug certificate.
    const androidDirectory: string = path.join(projectDirectory, TestConfig.TestAppName, 'android');
    const gradlewCommand = process.platform === 'darwin' || process.platform === 'linux' ? './gradlew' : 'gradlew';
    await TestUtil.getProcessOutput(`${gradlewCommand} assembleRelease`, {
      noLogStdOut: true,
      cwd: androidDirectory,
    });
  }

  canReuseInstalledApp(): boolean {
    // `pm clear` wipes the files dir and shared preferences, which hold all CodePush state.
    return true;
  }
}

class RNIOS extends Platform.IOS implements RNPlatform {
  constructor() {
    super(new Platform.IOSEmulatorManager());
  }

  /**
   * Returns the name of the bundle to be created for this platform.
   */
  getBundleName(): string {
    return 'main.jsbundle';
  }

  /**
   * Returns whether or not this platform supports diffs.
   */
  isDiffsSupported(): boolean {
    return true;
  }

  /**
   * Returns the path to the binary of the given project on this platform.
   */
  getBinaryPath(projectDirectory: string): string {
    return path.join(
      projectDirectory,
      TestConfig.TestAppName,
      'ios',
      'build',
      'Build',
      'Products',
      'Release-iphonesimulator',
      `${TestConfig.TestAppName}.app`,
    );
  }

  /**
   * Installs the platform on the given project.
   */
  async installPlatform(projectDirectory: string): Promise<void> {
    const iOSProject: string = path.join(projectDirectory, TestConfig.TestAppName, 'ios');
    const infoPlistPath: string = path.join(iOSProject, TestConfig.TestAppName, 'Info.plist');
    const appDelegatePath: string = path.join(iOSProject, TestConfig.TestAppName, 'AppDelegate.swift');
    const sceneDelegatePath: string = path.join(iOSProject, TestConfig.TestAppName, 'SceneDelegate.swift');
    const podfilePath: string = path.join(iOSProject, 'Podfile');
    const pbxprojPath = path.join(iOSProject, `${TestConfig.TestAppName}.xcodeproj`, 'project.pbxproj');

    if (TestConfig.isExpoApp) {
      // we use hard-coded deployment key and server url in app.json
      // Expo's scene delegate starts React Native with the module name it reads from the app
      // delegate, so the app delegate must override the "main" default.
      const appDelegateClass = /class AppDelegate:[^{]*\{/;
      const appDelegate = fs.readFileSync(appDelegatePath, 'utf8');
      if (!appDelegateClass.test(appDelegate)) {
        throw new Error(`Could not find the AppDelegate class in ${appDelegatePath}`);
      }
      fs.writeFileSync(
        appDelegatePath,
        appDelegate.replace(
          appDelegateClass,
          `$&\n  var reactNativeFactoryModuleName: String { "${TestConfig.TestAppName}" }\n`,
        ),
      );
      return;
    }

    // Install the Podfile
    await TestUtil.copyFile(path.join(TestConfig.templatePath, 'ios', 'Podfile'), podfilePath, true);
    await TestUtil.getProcessOutput(`pod install`, { cwd: iOSProject, noLogStdOut: true });
    await setPlistStringValue(infoPlistPath, 'CFBundleShortVersionString', '1.0.0');
    await setPlistStringValue(infoPlistPath, 'CodePushDeploymentKey', this.getDefaultDeploymentKey());
    await setPlistStringValue(infoPlistPath, 'CodePushServerURL', this.getServerUrl());
    await setPlistStringValue(infoPlistPath, 'CodePushPublicKey', codeSigningPublicKey);
    await setPlistBoolValue(infoPlistPath, 'CodePushEnableDeltaUpdates', true);
    // Fix the linker flag list in project.pbxproj (pod install adds an extra comma)
    TestUtil.replaceString(pbxprojPath, '"[$][(]inherited[)]",\\s*[)];', '"$(inherited)"\n\t\t\t\t);');
    // Add the correct bundle identifier
    TestUtil.replaceString(
      pbxprojPath,
      'PRODUCT_BUNDLE_IDENTIFIER = [^;]*',
      `PRODUCT_BUNDLE_IDENTIFIER = "${TestConfig.TestNamespace}"`,
    );
    // Match the app target's deployment target to the Podfile's `platform :ios` (and
    // CodePush.podspec's own deployment target). CodePush ships Swift sources, which
    // require the app's deployment target to be at least as high as the pod's; the
    // generated project's default falls below that.
    TestUtil.replaceString(pbxprojPath, 'IPHONEOS_DEPLOYMENT_TARGET = [^;]*', 'IPHONEOS_DEPLOYMENT_TARGET = 15.5');
    await TestUtil.copyFile(
      path.join(TestConfig.templatePath, 'ios', TestConfig.TestAppName, 'SceneDelegate.swift'),
      sceneDelegatePath,
      true,
    );
    TestUtil.replaceString(sceneDelegatePath, TestUtil.CODE_PUSH_TEST_APP_NAME_PLACEHOLDER, TestConfig.TestAppName);
  }

  /**
   * Installs the binary of the given project on this platform.
   */
  async installApp(projectDirectory: string): Promise<void> {
    await TestUtil.getProcessOutput(`xcrun simctl install booted ${this.getBinaryPath(projectDirectory)}`);
  }

  /**
   * Maps project directories to whether or not a real `xcodebuild` has completed for them yet.
   * Once true, subsequent scenario switches only need their JS bundle re-packaged, not a full
   * native rebuild, since the native code/Podfile don't change between scenarios.
   */
  private static hasBuiltOnce: { [projectDirectory: string]: boolean } = {};

  /**
   * Builds the binary of the project on this platform. Only performs a real `xcodebuild` the
   * first time; subsequent calls for the same project just re-bundle the JS (see `bundleOnly`).
   */
  async buildApp(projectDirectory: string): Promise<void> {
    if (RNIOS.hasBuiltOnce[projectDirectory]) {
      return this.bundleOnly(projectDirectory);
    }
    await this.realBuildApp(projectDirectory);
    RNIOS.hasBuiltOnce[projectDirectory] = true;
  }

  /**
   * Re-packages the JS bundle (and copies assets) into the already-built `.app`, by invoking
   * `react-native-xcode.sh` directly instead of going through a full `xcodebuild`. This is the
   * same script Xcode's "Bundle React Native code and images" build phase runs; the native code
   * doesn't change between scenarios, so re-running the whole build graph is unnecessary.
   */
  private async bundleOnly(projectDirectory: string): Promise<void> {
    const iOSProject: string = path.join(projectDirectory, TestConfig.TestAppName, 'ios');
    const configurationBuildDir = path.dirname(this.getBinaryPath(projectDirectory));
    const wrapperName = `${TestConfig.TestAppName}.app`;
    const scriptPath = path.join(
      projectDirectory,
      TestConfig.TestAppName,
      'node_modules',
      'react-native',
      'scripts',
      'react-native-xcode.sh',
    );

    const env = Object.assign({}, process.env, {
      CONFIGURATION: 'Release',
      PLATFORM_NAME: 'iphonesimulator',
      CONFIGURATION_BUILD_DIR: configurationBuildDir,
      TARGET_BUILD_DIR: configurationBuildDir,
      BUILT_PRODUCTS_DIR: configurationBuildDir,
      UNLOCALIZED_RESOURCES_FOLDER_PATH: wrapperName,
      WRAPPER_NAME: wrapperName,
      PROJECT_DIR: iOSProject,
      SRCROOT: iOSProject,
      SOURCE_ROOT: iOSProject,
      PODS_ROOT: path.join(iOSProject, 'Pods'),
    });

    await TestUtil.getProcessOutput(`"${scriptPath}"`, {
      cwd: iOSProject,
      env,
      timeout: 2 * 60 * 1000,
      noLogStdOut: true,
      noLogStdErr: true,
    });
  }

  /**
   * Performs a full `xcodebuild` of the project on this platform.
   */
  private async realBuildApp(projectDirectory: string): Promise<void> {
    const iOSProject: string = path.join(projectDirectory, TestConfig.TestAppName, 'ios');

    const targetEmulator = await this.getEmulatorManager().getTargetEmulator();
    await TestUtil.getProcessOutput(
      `xcodebuild -workspace ${path.join(iOSProject, TestConfig.TestAppName)}.xcworkspace -scheme ${
        TestConfig.TestAppName
      } -configuration Release -destination "platform=iOS Simulator,id=${targetEmulator}" -derivedDataPath build`,
      { cwd: iOSProject, timeout: 10 * 60 * 1000, maxBuffer: 1024 * 1024 * 5000, noLogStdOut: true },
    );
  }

  canReuseInstalledApp(): boolean {
    // Wiping the data container needs `defaults delete` on the container plist (cfprefsd caches it) plus `rm`,
    // and that costs about as much as a reinstall.
    return false;
  }
}

const supportedTargetPlatforms: Platform.IPlatform[] = [new RNAndroid(), new RNIOS()];

//////////////////////////////////////////////////////////////////////////////////////////
// Create the ProjectManager to use for the tests.

class RNProjectManager extends ProjectManager {
  /**
   * Returns the name of the plugin being tested, ie Cordova or React-Native
   */
  public getPluginName(): string {
    return 'React-Native';
  }

  /**
   * Copies over the template files into the specified project, overwriting existing files.
   *
   * In Bare React Native App, Codepush configuration is done through native template files.
   *
   * In Expo App, the copied native template files will be removed with `npx expo prebuild --clean` command later.
   * Codepush configuration in native side will be done through expo plugin.
   */
  public async copyTemplate(templatePath: string, projectDirectory: string): Promise<void> {
    async function copyDirectoryRecursively(directoryFrom: string, directoryTo: string): Promise<void> {
      const promises: Promise<void>[] = [];

      fs.readdirSync(directoryFrom).forEach((file) => {
        let fileStats: fs.Stats;
        const fileInFrom: string = path.join(directoryFrom, file);
        const fileInTo: string = path.join(directoryTo, file);

        try {
          fileStats = fs.statSync(fileInFrom);
        } catch {
          /* fs.statSync throws if the file doesn't exist. */
        }

        // If it is a file, just copy directly
        if (fileStats && fileStats.isFile()) {
          promises.push(TestUtil.copyFile(fileInFrom, fileInTo, true));
        } else {
          // If it is a directory, create the directory if it doesn't exist on the target and then copy over
          fs.mkdirSync(fileInTo, { recursive: true });
          promises.push(copyDirectoryRecursively(fileInFrom, fileInTo));
        }
      });

      await Promise.all(promises);
    }

    await copyDirectoryRecursively(templatePath, path.join(projectDirectory, TestConfig.TestAppName));
  }

  /**
   * Creates a new test application at the specified path, and configures it
   * with the given server URL, android and ios deployment keys.
   */
  public async setupProject(
    projectDirectory: string,
    templatePath: string,
    appName: string,
    _appNamespace: string,
    _version?: string,
  ): Promise<void> {
    fs.rmSync(projectDirectory, { recursive: true, force: true });
    fs.mkdirSync(projectDirectory, { recursive: true });
    const appDirectory = path.join(projectDirectory, TestConfig.TestAppName);

    if (TestConfig.isExpoApp) {
      await TestUtil.getProcessOutput(`npx create-expo-app@latest ${appName} --template blank@sdk-58`, {
        cwd: projectDirectory,
        timeout: 30 * 60 * 1000,
        noLogStdOut: true,
      });
      console.log(`"npx expo init ${appName}" success. cwd=${projectDirectory}`);
      await this.copyTemplate(templatePath, projectDirectory);

      const appJsonPath = path.join(appDirectory, 'app.json');
      // app.json is JSON, so the PEM's line breaks must stay escaped rather than literal.
      const escapedPublicKey = codeSigningPublicKey.replace(/\n/g, '\\n');
      TestUtil.replaceString(appJsonPath, CODE_SIGNING_PUBLIC_KEY_PLACEHOLDER, escapedPublicKey);

      await TestUtil.getProcessOutput(TestConfig.thisPluginInstallString, {
        cwd: appDirectory,
        noLogStdOut: true,
        noLogStdErr: true,
      });
      await installExpoBundleTooling(appDirectory);
      // create-expo-app's blank template ships without a metro.config.js. react-native-xcode.sh's
      // bundling step (used both for the initial build and for fast-path scenario-switch rebuilds)
      // shells out to react-native's cli.js, which throws "No Metro config found" without one.
      await TestUtil.getProcessOutput('npx expo customize metro.config.js', { cwd: appDirectory, noLogStdOut: true });
      await TestUtil.getProcessOutput(`npx expo prebuild --clean${getExpoPrebuildPlatformFlag()}`, {
        cwd: appDirectory,
        noLogStdOut: true,
      });

      // Skipped entirely on iOS-only runs, where prebuild no longer generates the android/ folder.
      const androidManifestPath = path.join(appDirectory, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
      if (fs.existsSync(androidManifestPath)) {
        ensureAndroidCleartextTraffic(androidManifestPath);
      }
      return;
    }

    try {
      await TestUtil.getProcessOutput(
        `npx @react-native-community/cli init ${appName} --version 0.88.0 --install-pods --skip-spm`,
        { cwd: projectDirectory, timeout: 30 * 60 * 1000, noLogStdOut: true },
      );
      console.log(`"npx @react-native-community/cli init ${appName}" success. cwd=${projectDirectory}`);
      await this.copyTemplate(templatePath, projectDirectory);
      await TestUtil.getProcessOutput(TestConfig.thisPluginInstallString, {
        cwd: appDirectory,
        noLogStdOut: true,
        noLogStdErr: true,
      });
    } catch (error) {
      console.log(`"npx @react-native-community/cli init ${appName} failed". cwd=${projectDirectory}`, error);
      throw new Error(String(error));
    }
  }

  /** JSON mapping project directories to the current scenario
   *
   *  EXAMPLE:
   *  {
   *      "TEMP_DIR/test-run": "scenarios/scenarioCheckForUpdate.js",
   *      "TEMP_DIR/updates": "scenarios/updateSync.js"
   *  }
   */
  private static currentScenario: Record<string, string> = {};

  /** JSON mapping project directories to whether or not they've built the current scenario
   *
   *  EXAMPLE:
   *  {
   *      "TEMP_DIR/test-run": "true",
   *      "TEMP_DIR/updates": "false"
   *  }
   */
  private static currentScenarioHasBuilt: Record<string, boolean> = {};

  /** Project directories whose latest build is installed on the target. */
  private static latestBuildIsInstalled: Record<string, boolean> = {};

  /**
   * Sets up the scenario for a test in an already existing project.
   */
  public async setupScenario(
    projectDirectory: string,
    appId: string,
    templatePath: string,
    jsPath: string,
    targetPlatform: Platform.IPlatform,
    version?: string,
  ): Promise<void> {
    // We don't need to anything if it is the current scenario.
    if (RNProjectManager.currentScenario[projectDirectory] === jsPath) return;
    RNProjectManager.currentScenario[projectDirectory] = jsPath;
    RNProjectManager.currentScenarioHasBuilt[projectDirectory] = false;

    const indexHtml = 'index.js';
    const templateIndexPath = path.join(templatePath, indexHtml);
    const destinationIndexPath = path.join(projectDirectory, TestConfig.TestAppName, indexHtml);

    const scenarioJs = `scenarios/${jsPath}`;

    console.log(`Setting up scenario ${jsPath} in ${projectDirectory}`);

    // Copy index html file and replace
    await TestUtil.copyFile(templateIndexPath, destinationIndexPath, true);
    TestUtil.replaceString(destinationIndexPath, TestUtil.CODE_PUSH_TEST_APP_NAME_PLACEHOLDER, TestConfig.TestAppName);
    TestUtil.replaceString(destinationIndexPath, TestUtil.SERVER_URL_PLACEHOLDER, targetPlatform.getServerUrl());
    TestUtil.replaceString(destinationIndexPath, TestUtil.INDEX_JS_PLACEHOLDER, scenarioJs);
    TestUtil.replaceString(destinationIndexPath, TestUtil.CODE_PUSH_APP_VERSION_PLACEHOLDER, version);
  }

  /**
   * Creates a CodePush update package zip for a project.
   */
  public async createUpdateArchive(
    projectDirectory: string,
    targetPlatform: Platform.IPlatform,
    isDiff?: boolean,
  ): Promise<string> {
    const t0 = Date.now();
    const appDirectory = path.join(projectDirectory, TestConfig.TestAppName);
    const bundleFolder: string = path.join(appDirectory, 'CodePush/');
    const bundleName: string = (targetPlatform as unknown as RNPlatform).getBundleName();
    const bundlePath: string = path.join(bundleFolder, bundleName);
    fs.rmSync(bundleFolder, { recursive: true, force: true });
    fs.mkdirSync(bundleFolder, { recursive: true });

    if (TestConfig.isExpoApp) {
      // No `prebuild --clean`: this project's native tree is already a clean Expo-managed one from
      // setupProject, app.json never changes between these repeated calls, and nothing ever
      // builds this project's native code (only `react-native bundle` reads from it) - a full
      // wipe-and-regenerate here is pure wasted cost, incremental reconciliation is a no-op.
      await TestUtil.getProcessOutput(`npx expo prebuild --platform ${targetPlatform.getName()}`, {
        cwd: appDirectory,
        noLogStdOut: true,
      });
    }
    // Using react-native bundle instead of expo export because code-push-cli uses react-native-cli to build the app.
    await TestUtil.getProcessOutput(
      `npx react-native bundle --entry-file index.js --platform ${targetPlatform.getName()} --bundle-output ${
        bundlePath
      } --assets-dest ${bundleFolder} --dev false`,
      { cwd: appDirectory, noLogStdOut: true },
    );
    await signAndRecordUpdateArchive(bundleFolder, isDiff);
    const result = await TestUtil.archiveFolder(bundleFolder, '', path.join(appDirectory, 'update.zip'), isDiff);
    console.log(
      `[TIMING] createUpdateArchive(${projectDirectory}, ${targetPlatform.getName()}) took ${Date.now() - t0}ms`,
    );
    return result;
  }

  /** JSON file containing the platforms the plugin is currently installed for.
   *  Keys must match targetPlatform.getName()!
   *
   *  EXAMPLE:
   *  {
   *      "android": true,
   *      "ios": false
   *  }
   */
  private static platformsJSON: string = 'platforms.json';

  /**
   * Prepares a specific platform for tests.
   */
  public async preparePlatform(projectDirectory: string, targetPlatform: Platform.IPlatform): Promise<void> {
    const platformsJSONPath = path.join(projectDirectory, RNProjectManager.platformsJSON);

    // We create a JSON file in the project folder to contain the installed platforms.
    // Check the file to see if the plugin for this platform has been installed and update the file appropriately.
    if (!fs.existsSync(platformsJSONPath)) {
      fs.writeFileSync(platformsJSONPath, '{}');
    }

    const platformJSON = eval(`(${fs.readFileSync(platformsJSONPath, 'utf8')})`);
    if (platformJSON[targetPlatform.getName()] === true) {
      console.log(`Platform ${targetPlatform.getName()} is already installed in ${projectDirectory}!`);
      return;
    }
    platformJSON[targetPlatform.getName()] = true;
    fs.writeFileSync(platformsJSONPath, JSON.stringify(platformJSON));
    await (targetPlatform as unknown as RNPlatform).installPlatform(projectDirectory);
  }

  /**
   * Cleans up a specific platform after tests.
   */
  public async cleanupAfterPlatform(_projectDirectory: string, _targetPlatform: Platform.IPlatform): Promise<void> {
    // Can't uninstall from command line, so noop.
  }

  /**
   * Runs the test app on the given target / platform.
   */
  public async runApplication(projectDirectory: string, targetPlatform: Platform.IPlatform): Promise<void> {
    console.log(`Running project in ${projectDirectory} on ${targetPlatform.getName()}`);
    const runAppStart = Date.now();
    const willBuild = !RNProjectManager.currentScenarioHasBuilt[projectDirectory];

    // Build if this scenario has not yet been built.
    if (!RNProjectManager.currentScenarioHasBuilt[projectDirectory]) {
      RNProjectManager.currentScenarioHasBuilt[projectDirectory] = true;
      RNProjectManager.latestBuildIsInstalled[projectDirectory] = false;
      const buildStart = Date.now();
      await (targetPlatform as unknown as RNPlatform).buildApp(projectDirectory);
      console.log(
        `[TIMING] ${targetPlatform.getName()} buildApp(${projectDirectory}) took ${Date.now() - buildStart}ms`,
      );
    }

    const canReuseInstalledApp = (targetPlatform as unknown as RNPlatform).canReuseInstalledApp();
    if (canReuseInstalledApp && RNProjectManager.latestBuildIsInstalled[projectDirectory]) {
      console.log(`Reusing the installed ${targetPlatform.getName()} app`);
    } else {
      if (!canReuseInstalledApp) {
        // Uninstall the app so that the installation is clean and no files are left around for each test.
        const uninstallStart = Date.now();
        await targetPlatform.getEmulatorManager().uninstallApplication(TestConfig.TestNamespace);
        console.log(`[TIMING] ${targetPlatform.getName()} uninstallApplication took ${Date.now() - uninstallStart}ms`);
      }
      // Otherwise the data is already wiped, so installing over the old build gives the same clean state.

      const installStart = Date.now();
      await (targetPlatform as unknown as RNPlatform).installApp(projectDirectory);
      RNProjectManager.latestBuildIsInstalled[projectDirectory] = true;
      console.log(`[TIMING] ${targetPlatform.getName()} installApp took ${Date.now() - installStart}ms`);
    }

    const launchStart = Date.now();
    await targetPlatform.getEmulatorManager().launchInstalledApplication(TestConfig.TestNamespace);
    console.log(`[TIMING] ${targetPlatform.getName()} launch took ${Date.now() - launchStart}ms`);

    console.log(
      `[TIMING] ${targetPlatform.getName()} runApplication total (built=${willBuild}) took ${Date.now() - runAppStart}ms`,
    );
  }
}

//////////////////////////////////////////////////////////////////////////////////////////
// Scenarios used in the tests.

const ScenarioCheckForUpdatePath = 'scenarioCheckForUpdate.js';
const ScenarioCheckForUpdateCustomKey = 'scenarioCheckForUpdateCustomKey.js';
const ScenarioDisallowRestartImmediate = 'scenarioDisallowRestartImmediate.js';
const ScenarioDisallowRestartOnResume = 'scenarioDisallowRestartOnResume.js';
const ScenarioDisallowRestartOnSuspend = 'scenarioDisallowRestartOnSuspend.js';
const ScenarioDownloadUpdate = 'scenarioDownloadUpdate.js';
const ScenarioInstall = 'scenarioInstall.js';
const ScenarioInstallOnResumeWithRevert = 'scenarioInstallOnResumeWithRevert.js';
const ScenarioInstallOnSuspendWithRevert = 'scenarioInstallOnSuspendWithRevert.js';
const ScenarioInstallOnRestartWithRevert = 'scenarioInstallOnRestartWithRevert.js';
const ScenarioInstallWithRevert = 'scenarioInstallWithRevert.js';
const ScenarioInstallRestart2x = 'scenarioInstallRestart2x.js';
const ScenarioSync1x = 'scenarioSync.js';
const ScenarioSyncResume = 'scenarioSyncResume.js';
const ScenarioSyncSuspend = 'scenarioSyncSuspend.js';
const ScenarioSyncResumeDelay = 'scenarioSyncResumeDelay.js';
const ScenarioSyncRestartDelay = 'scenarioSyncRestartDelay.js';
const ScenarioSyncSuspendDelay = 'scenarioSyncSuspendDelay.js';
const ScenarioSync2x = 'scenarioSync2x.js';
const ScenarioSyncRestart2x = 'scenarioSyncRestart2x.js';
const ScenarioRestart = 'scenarioRestart.js';
const ScenarioRestart2x = 'scenarioRestart2x.js';
const ScenarioSyncMandatoryDefault = 'scenarioSyncMandatoryDefault.js';
const ScenarioSyncMandatoryResume = 'scenarioSyncMandatoryResume.js';
const ScenarioSyncMandatoryRestart = 'scenarioSyncMandatoryRestart.js';
const ScenarioSyncMandatorySuspend = 'scenarioSyncMandatorySuspend.js';

const UpdateDeviceReady = 'updateDeviceReady.js';
const UpdateNotifyApplicationReady = 'updateNotifyApplicationReady.js';
const UpdateSync = 'updateSync.js';
const UpdateSync2x = 'updateSync2x.js';
const UpdateNotifyApplicationReadyConditional = 'updateNARConditional.js';

//////////////////////////////////////////////////////////////////////////////////////////
// Forward the app's device log (the CodePush native and JS lines) into this run's output. By
// default, a run log contains nothing whatsoever from the app, and there's no way to tell from a
// CI log which native path a test took.

let deviceLogProcess: childProcess.ChildProcess = null;
let deviceLogBuffer = '';

function readIOSLogEvent(line: string): string {
  try {
    // `log stream` opens with a human-readable banner before the ndjson starts, so
    // anything unparseable is expected and simply skipped.
    return (JSON.parse(line).eventMessage || '').trim() || null;
  } catch {
    return null;
  }
}

function startDeviceLogForwarding(): void {
  const isIOS = TestUtil.readMochaCommandLineFlag('--ios');
  const isAndroid = TestUtil.readMochaCommandLineFlag('--android');
  if (deviceLogProcess || (!isIOS && !isAndroid)) {
    return;
  }

  // The two platforms filter differently. iOS filters on CodePush's own message prefix in
  // the log command itself, and emits one JSON object per line. "--level info" is required for
  // the JS lines: React Native logs console.log and console.warn at the info level, which
  // `log stream` drops by default. Android filters by log tag: "ReactNative" (native) and
  // "ReactNativeJS" (JS console) are shared with React Native's own logging, but a release build
  // barely uses them, so it's good enough. "-T 1" starts at the tail rather than replaying
  // earlier runs' output, without mutating device state the way "logcat -c" would.
  const commandArgs = isIOS
    ? [
        'simctl',
        'spawn',
        'booted',
        'log',
        'stream',
        '--style',
        'ndjson',
        '--level',
        'info',
        '--predicate',
        'eventMessage CONTAINS "[CodePush]"',
      ]
    : ['logcat', '-v', 'brief', '-T', '1', 'ReactNative:D', 'ReactNativeJS:D', '*:S'];

  const logProcess = childProcess.spawn(isIOS ? 'xcrun' : 'adb', commandArgs, { stdio: ['ignore', 'pipe', 'ignore'] });

  logProcess.stdout.setEncoding('utf8');
  logProcess.stdout.on('data', (chunk: string) => {
    deviceLogBuffer += chunk;
    const lines = deviceLogBuffer.split('\n');
    // The last element is either empty or a partial line still being written.
    deviceLogBuffer = lines.pop() || '';

    lines.forEach((line) => {
      const message = isIOS ? readIOSLogEvent(line) : line.trim();
      if (message) {
        console.log(`[DEVICE] ${message}`);
      }
    });
  });

  // Failing to stream logs must never fail the run, this is diagnostics only. The handler
  // is also required: an unhandled "error" event on a child process throws.
  logProcess.on('error', (error: Error) => {
    console.log(`[DEVICE] Could not stream device logs: ${error.message}`);
  });

  // A process that spawns fine but later dies (e.g. simulator not booted yet) emits
  // "close", not "error". Reset state so the next beforeEach can restart streaming,
  // instead of leaving deviceLogProcess set and silently losing logs for the rest of the run.
  logProcess.on('close', (code: number) => {
    if (deviceLogProcess === logProcess) {
      console.log(`[DEVICE] Device log stream exited (code ${code}), will retry`);
      deviceLogProcess = null;
      deviceLogBuffer = '';
    }
  });

  deviceLogProcess = logProcess;
}

beforeEach(function () {
  startDeviceLogForwarding();
});

after(function () {
  if (deviceLogProcess) {
    deviceLogProcess.kill();
    deviceLogProcess = null;
  }
});

//////////////////////////////////////////////////////////////////////////////////////////
// Collect iOS Simulator crash reports for failed tests (e.g. the app under test crashed and
// the harness just idled until the test timeout), so they can be uploaded as CI artifacts.

const crashReportsDir = path.join(os.homedir(), 'Library/Logs/DiagnosticReports');
const crashLogsOutputDir = path.join(process.cwd(), 'test', 'crash-logs');
let seenCrashReports: Set<string>;

before(function () {
  seenCrashReports = new Set(fs.existsSync(crashReportsDir) ? fs.readdirSync(crashReportsDir) : []);
});

afterEach(function () {
  if (!this.currentTest || this.currentTest.state !== 'failed' || !fs.existsSync(crashReportsDir)) {
    return;
  }

  const newCrashReports = fs.readdirSync(crashReportsDir).filter((fileName) => !seenCrashReports.has(fileName));
  if (newCrashReports.length === 0) {
    return;
  }

  fs.mkdirSync(crashLogsOutputDir, { recursive: true });
  newCrashReports.forEach((fileName) => {
    fs.copyFileSync(path.join(crashReportsDir, fileName), path.join(crashLogsOutputDir, fileName));
    seenCrashReports.add(fileName);
    console.log(
      `[CRASH] Copied crash report for failed test "${this.currentTest.title}" to test/crash-logs/${fileName}`,
    );
  });
});

//////////////////////////////////////////////////////////////////////////////////////////
// Initialize the tests.

PluginTestingFramework.initializeTests(
  new RNProjectManager(),
  supportedTargetPlatforms,
  (projectManager: ProjectManager, targetPlatform: Platform.IPlatform) => {
    TestBuilder.describe(
      '#window.codePush.checkForUpdate',
      () => {
        TestBuilder.it('window.codePush.checkForUpdate.noUpdate', false, (done: Mocha.Done) => {
          const noUpdateResponse = ServerUtil.createDefaultResponse();
          noUpdateResponse.is_available = false;
          noUpdateResponse.target_binary_range = '0.0.1';
          ServerUtil.updateResponse = { update_info: noUpdateResponse };

          ServerUtil.testMessageCallback = (requestBody: TestMessageRequest) => {
            try {
              assert.strictEqual(requestBody.message, ServerUtil.TestMessage.CHECK_UP_TO_DATE);
              done();
            } catch (e) {
              done(e);
            }
          };

          projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
        });

        TestBuilder.it('window.codePush.checkForUpdate.sendsBinaryHash', false, (done: Mocha.Done) => {
          if (!(targetPlatform as unknown as RNPlatform).isDiffsSupported()) {
            console.log(`${targetPlatform.getName()} does not send a binary hash!`);
            done();
            return;
          }

          const noUpdateResponse = ServerUtil.createDefaultResponse();
          noUpdateResponse.is_available = false;
          noUpdateResponse.target_binary_range = '0.0.1';

          ServerUtil.updateCheckCallback = (request: UpdateCheckRequest) => {
            try {
              assert(request.query.package_hash);
            } catch (e) {
              done(e);
            }
          };

          ServerUtil.updateResponse = { update_info: noUpdateResponse };

          ServerUtil.testMessageCallback = (requestBody: TestMessageRequest) => {
            try {
              assert.strictEqual(requestBody.message, ServerUtil.TestMessage.CHECK_UP_TO_DATE);
              done();
            } catch (e) {
              done(e);
            }
          };

          projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
        });

        TestBuilder.it('window.codePush.checkForUpdate.noUpdate.updateAppVersion', false, (done: Mocha.Done) => {
          const updateAppVersionResponse = ServerUtil.createDefaultResponse();
          updateAppVersionResponse.is_available = true;
          updateAppVersionResponse.target_binary_range = '2.0.0';
          updateAppVersionResponse.update_app_version = true;

          ServerUtil.updateResponse = { update_info: updateAppVersionResponse };

          ServerUtil.testMessageCallback = (requestBody: TestMessageRequest) => {
            try {
              assert.strictEqual(requestBody.message, ServerUtil.TestMessage.CHECK_UP_TO_DATE);
              done();
            } catch (e) {
              done(e);
            }
          };

          projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
        });

        TestBuilder.it('window.codePush.checkForUpdate.update', true, (done: Mocha.Done) => {
          const updateResponse = ServerUtil.createUpdateResponse();
          ServerUtil.updateResponse = { update_info: updateResponse };

          ServerUtil.testMessageCallback = (requestBody: TestMessageRequest) => {
            try {
              assert.strictEqual(requestBody.message, ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE);
              assert.notStrictEqual(requestBody.args[0], null);
              const remotePackage = requestBody.args[0];
              assert.strictEqual(remotePackage.downloadUrl, updateResponse.download_url);
              assert.strictEqual(remotePackage.isMandatory, updateResponse.is_mandatory);
              assert.strictEqual(remotePackage.label, updateResponse.label);
              assert.strictEqual(remotePackage.versionLabel, updateResponse.version_label);
              assert.strictEqual(remotePackage.packageHash, updateResponse.package_hash);
              assert.strictEqual(remotePackage.packageSize, updateResponse.package_size);
              assert.strictEqual(remotePackage.deploymentKey, targetPlatform.getDefaultDeploymentKey());
              done();
            } catch (e) {
              done(e);
            }
          };

          ServerUtil.updateCheckCallback = (request: UpdateCheckRequest) => {
            try {
              assert.notStrictEqual(null, request);
              assert.strictEqual(request.query.deployment_key, targetPlatform.getDefaultDeploymentKey());
              // The test apps enable delta updates, so this checks the flag end to end: native config -> getConfiguration() -> SDK.
              assert.strictEqual(request.query.capabilities, 'binary_diff:bsdiff');
            } catch (e) {
              done(e);
            }
          };

          projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
        });

        TestBuilder.it('window.codePush.checkForUpdate.error', false, (done: Mocha.Done) => {
          ServerUtil.updateResponse = 'invalid {{ json';

          ServerUtil.testMessageCallback = (requestBody: TestMessageRequest) => {
            try {
              assert.strictEqual(requestBody.message, ServerUtil.TestMessage.CHECK_ERROR);
              done();
            } catch (e) {
              done(e);
            }
          };

          projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
        });
      },
      ScenarioCheckForUpdatePath,
    );

    TestBuilder.describe(
      '#window.codePush.checkForUpdate.customKey',
      () => {
        TestBuilder.it('window.codePush.checkForUpdate.customKey.update', false, (done: Mocha.Done) => {
          const updateResponse = ServerUtil.createUpdateResponse();
          ServerUtil.updateResponse = { update_info: updateResponse };

          ServerUtil.updateCheckCallback = (request: UpdateCheckRequest) => {
            try {
              assert.notStrictEqual(null, request);
              assert.strictEqual(request.query.deployment_key, 'CUSTOM-DEPLOYMENT-KEY');
              done();
            } catch (e) {
              done(e);
            }
          };

          projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
        });
      },
      ScenarioCheckForUpdateCustomKey,
    );

    TestBuilder.describe(
      '#remotePackage.download',
      () => {
        TestBuilder.it('remotePackage.download.success', false, (done: Mocha.Done) => {
          const updateResponse = ServerUtil.createUpdateResponse(false, targetPlatform);
          ServerUtil.updateResponse = { update_info: updateResponse };

          /* pass the path to any file for download (here, index.js) to make sure the download completed callback is invoked */
          ServerUtil.updatePackagePath = path.join(TestConfig.templatePath, 'index.js');

          let sawUpdateAvailable = false;
          let finished = false;
          ServerUtil.testMessageCallback = (requestBody: TestMessageRequest) => {
            if (finished) {
              return;
            }
            try {
              if (requestBody.message === ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE) {
                sawUpdateAvailable = true;
                return;
              }
              assert.strictEqual(requestBody.message, ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED);
              assert(sawUpdateAvailable, 'download reported before the update check');
              // The local package is read back from native storage, so this covers the metadata round trip.
              const localPackage = requestBody.args[0];
              assert.strictEqual(localPackage.label, updateResponse.label);
              assert.strictEqual(localPackage.versionLabel, updateResponse.version_label);
              finished = true;
              done();
            } catch (e) {
              finished = true;
              done(e);
            }
          };

          projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
        });

        TestBuilder.it('remotePackage.download.error', false, async (done: Mocha.Done) => {
          try {
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

            /* pass an invalid update url */
            ServerUtil.updateResponse.update_info.download_url = 'http://invalid_url';

            projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);

            await ServerUtil.expectTestMessages([
              ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
              ServerUtil.TestMessage.DOWNLOAD_ERROR,
            ]);

            done();
          } catch (e) {
            done(e);
          }
        });
      },
      ScenarioDownloadUpdate,
    );

    TestBuilder.describe(
      '#localPackage.install',
      () => {
        // // CHANGE THIS TEST CASE, accepts both a jsbundle and a zip
        // TestBuilder.it("localPackage.install.unzip.error",
        //     (done: Mocha.Done) => {
        //         ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

        //         /* pass an invalid zip file, here, index.js */
        //         ServerUtil.updatePackagePath = path.join(TestConfig.templatePath, "index.js");

        //         var deferred = Promise.withResolvers<void>();
        //         deferred.promise.then(() => { done(); }, (e) => { done(e); });

        //         ServerUtil.testMessageCallback = PluginTestingFramework.verifyMessages([
        //             ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
        //             ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED,
        //             ServerUtil.TestMessage.INSTALL_ERROR], deferred);

        //         projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
        //     }, false),

        TestBuilder.it('localPackage.install.handlesDiff.againstBinary', false, async (done: Mocha.Done) => {
          try {
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

            /* create an update */
            const updatePath = await setupUpdateScenario(
              projectManager,
              targetPlatform,
              UpdateNotifyApplicationReady,
              'Diff Update 1',
            );

            ServerUtil.updatePackagePath = updatePath;
            projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
            await ServerUtil.expectTestMessages([
              ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
              ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED,
              ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
            ]);

            /* run the app again to ensure it was not reverted */
            targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
            await ServerUtil.expectTestMessages([ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE]);

            done();
          } catch (e) {
            done(e);
          }
        });

        TestBuilder.it('localPackage.install.immediately', false, async (done: Mocha.Done) => {
          try {
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

            /* create an update */
            const updatePath = await setupUpdateScenario(
              projectManager,
              targetPlatform,
              UpdateNotifyApplicationReady,
              'Update 1',
            );

            ServerUtil.updatePackagePath = updatePath;
            projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
            await ServerUtil.expectTestMessages([
              ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
              ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED,
              ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
            ]);

            /* run the app again to ensure it was not reverted */
            targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
            await ServerUtil.expectTestMessages([ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE]);

            done();
          } catch (e) {
            done(e);
          }
        });
      },
      ScenarioInstall,
    );

    TestBuilder.describe(
      '#localPackage.install.codeSigning',
      () => {
        TestBuilder.it('localPackage.install.codeSigning.tamperedSignature', false, async (done: Mocha.Done) => {
          try {
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

            /* create a normal update, then tamper with its signature after it's been signed */
            const updatePath = await setupTamperedSignatureUpdateScenario(
              projectManager,
              targetPlatform,
              UpdateNotifyApplicationReady,
              'Tampered Update',
            );
            ServerUtil.updatePackagePath = updatePath;
            projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
            await ServerUtil.expectTestMessages([
              ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
              ServerUtil.TestMessage.DOWNLOAD_ERROR,
            ]);
            done();
          } catch (e) {
            done(e);
          }
        });
      },
      ScenarioInstall,
    );

    TestBuilder.describe(
      '#localPackage.install.revert',
      () => {
        TestBuilder.it('localPackage.install.revert.dorevert', false, async (done: Mocha.Done) => {
          try {
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

            /* create an update */
            const updatePath = await setupUpdateScenario(
              projectManager,
              targetPlatform,
              UpdateDeviceReady,
              'Update 1 (bad update)',
            );

            ServerUtil.updatePackagePath = updatePath;
            projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
            await ServerUtil.expectTestMessages([
              ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
              ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED,
              ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
            ]);

            /* restart the app to ensure it was reverted; the native rollback path marks
            the failed update's hash as failed immediately, so the same update should
            now be rejected outright rather than being re-downloaded and retried */
            targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
            await ServerUtil.expectTestMessages([ServerUtil.TestMessage.UPDATE_FAILED_PREVIOUSLY]);

            done();
          } catch (e) {
            done(e);
          }
        });

        TestBuilder.it('localPackage.install.revert.norevert', false, async (done: Mocha.Done) => {
          try {
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

            /* create an update */
            const updatePath = await setupUpdateScenario(
              projectManager,
              targetPlatform,
              UpdateNotifyApplicationReady,
              'Update 1 (good update)',
            );

            ServerUtil.updatePackagePath = updatePath;
            projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
            await ServerUtil.expectTestMessages([
              ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
              ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED,
              ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
            ]);

            /* run the app again to ensure it was not reverted */
            targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
            await ServerUtil.expectTestMessages([ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE]);

            done();
          } catch (e) {
            done(e);
          }
        });
      },
      ScenarioInstallWithRevert,
    );

    TestBuilder.describe(
      '#localPackage.installOnNextResume',
      () => {
        TestBuilder.it('localPackage.installOnNextResume.dorevert', true, async (done: Mocha.Done) => {
          try {
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

            const updatePath = await setupUpdateScenario(projectManager, targetPlatform, UpdateDeviceReady, 'Update 1');

            ServerUtil.updatePackagePath = updatePath;
            projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
            await ServerUtil.expectTestMessages([
              ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
              ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED,
              ServerUtil.TestMessage.UPDATE_INSTALLED,
            ]);

            /* resume the application */
            await resumeApplicationAndExpectTestMessages(targetPlatform, [
              ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
            ]);

            /* restart to revert it */
            targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
            await ServerUtil.expectTestMessages([ServerUtil.TestMessage.UPDATE_FAILED_PREVIOUSLY]);

            done();
          } catch (e) {
            done(e);
          }
        });

        TestBuilder.it('localPackage.installOnNextResume.norevert', false, async (done: Mocha.Done) => {
          try {
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

            /* create an update */
            const updatePath = await setupUpdateScenario(
              projectManager,
              targetPlatform,
              UpdateNotifyApplicationReady,
              'Update 1 (good update)',
            );

            ServerUtil.updatePackagePath = updatePath;
            projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
            await ServerUtil.expectTestMessages([
              ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
              ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED,
              ServerUtil.TestMessage.UPDATE_INSTALLED,
            ]);

            /* resume the application */
            await resumeApplicationAndExpectTestMessages(targetPlatform, [
              ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
            ]);

            /* restart to make sure it did not revert */
            targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
            await ServerUtil.expectTestMessages([ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE]);

            done();
          } catch (e) {
            done(e);
          }
        });
      },
      ScenarioInstallOnResumeWithRevert,
    );

    TestBuilder.describe(
      '#localPackage.installOnNextSuspend',
      () => {
        TestBuilder.it('localPackage.installOnNextSuspend.dorevert', true, async (done: Mocha.Done) => {
          try {
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

            const updatePath = await setupUpdateScenario(projectManager, targetPlatform, UpdateDeviceReady, 'Update 1');

            ServerUtil.updatePackagePath = updatePath;
            projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
            await ServerUtil.expectTestMessages([
              ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
              ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED,
              ServerUtil.TestMessage.UPDATE_INSTALLED,
            ]);

            /* resume the application */
            await resumeApplicationAndExpectTestMessages(targetPlatform, [
              ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
            ]);

            /* restart to revert it */
            targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
            await ServerUtil.expectTestMessages([ServerUtil.TestMessage.UPDATE_FAILED_PREVIOUSLY]);

            done();
          } catch (e) {
            done(e);
          }
        });

        TestBuilder.it('localPackage.installOnNextSuspend.norevert', false, async (done: Mocha.Done) => {
          try {
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

            /* create an update */
            const updatePath = await setupUpdateScenario(
              projectManager,
              targetPlatform,
              UpdateNotifyApplicationReady,
              'Update 1 (good update)',
            );

            ServerUtil.updatePackagePath = updatePath;
            projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
            await ServerUtil.expectTestMessages([
              ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
              ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED,
              ServerUtil.TestMessage.UPDATE_INSTALLED,
            ]);

            /* resume the application */
            await resumeApplicationAndExpectTestMessages(targetPlatform, [
              ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
            ]);

            /* restart to make sure it did not revert */
            targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
            await ServerUtil.expectTestMessages([ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE]);

            done();
          } catch (e) {
            done(e);
          }
        });
      },
      ScenarioInstallOnSuspendWithRevert,
    );

    TestBuilder.describe(
      'localPackage installOnNextRestart',
      () => {
        TestBuilder.it('localPackage.installOnNextRestart.dorevert', false, async (done: Mocha.Done) => {
          try {
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

            const updatePath = await setupUpdateScenario(projectManager, targetPlatform, UpdateDeviceReady, 'Update 1');

            ServerUtil.updatePackagePath = updatePath;
            projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
            await ServerUtil.expectTestMessages([
              ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
              ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED,
              ServerUtil.TestMessage.UPDATE_INSTALLED,
            ]);

            /* restart the application */
            console.log(`Update hash: ${ServerUtil.updateResponse.update_info.package_hash}`);
            targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
            await ServerUtil.expectTestMessages([ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE]);

            /* restart the application */
            console.log(`Update hash: ${ServerUtil.updateResponse.update_info.package_hash}`);
            targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
            await ServerUtil.expectTestMessages([ServerUtil.TestMessage.UPDATE_FAILED_PREVIOUSLY]);

            done();
          } catch (e) {
            done(e);
          }
        });

        TestBuilder.it('localPackage.installOnNextRestart.norevert', true, async (done: Mocha.Done) => {
          try {
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

            /* create an update */
            const updatePath = await setupUpdateScenario(
              projectManager,
              targetPlatform,
              UpdateNotifyApplicationReady,
              'Update 1 (good update)',
            );

            ServerUtil.updatePackagePath = updatePath;
            projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
            await ServerUtil.expectTestMessages([
              ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
              ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED,
              ServerUtil.TestMessage.UPDATE_INSTALLED,
            ]);

            /* "resume" the application - run it again */
            targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
            await ServerUtil.expectTestMessages([ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE]);

            /* run again to make sure it did not revert */
            targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
            await ServerUtil.expectTestMessages([ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE]);

            done();
          } catch (e) {
            done(e);
          }
        });

        TestBuilder.it('localPackage.installOnNextRestart.revertToPrevious', false, async (done: Mocha.Done) => {
          try {
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

            /* create an update */
            const updatePath = await setupUpdateScenario(
              projectManager,
              targetPlatform,
              UpdateNotifyApplicationReadyConditional,
              'Update 1 (good update)',
            );

            ServerUtil.updatePackagePath = updatePath;
            projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
            await ServerUtil.expectTestMessages([
              ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
              ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED,
              ServerUtil.TestMessage.UPDATE_INSTALLED,
            ]);

            /* run good update, set up another (bad) update */
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };
            setupUpdateScenario(projectManager, targetPlatform, UpdateDeviceReady, 'Update 2 (bad update)').then(() => {
              return targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
            });
            await ServerUtil.expectTestMessages([
              ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
              ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
              ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED,
              ServerUtil.TestMessage.UPDATE_INSTALLED,
            ]);

            /* run the bad update without calling notifyApplicationReady */
            targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
            await ServerUtil.expectTestMessages([ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE]);

            /* run the good update and don't call notifyApplicationReady - it should not revert */
            ServerUtil.testMessageResponse = ServerUtil.TestMessageResponse.SKIP_NOTIFY_APPLICATION_READY;
            targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
            await ServerUtil.expectTestMessages([
              ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
              ServerUtil.TestMessage.SKIPPED_NOTIFY_APPLICATION_READY,
            ]);

            /* run the application again */
            ServerUtil.testMessageResponse = undefined;
            targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
            await ServerUtil.expectTestMessages([
              ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
              ServerUtil.TestMessage.UPDATE_FAILED_PREVIOUSLY,
            ]);

            done();
          } catch (e) {
            done(e);
          }
        });
      },
      ScenarioInstallOnRestartWithRevert,
    );

    TestBuilder.describe(
      '#codePush.restartApplication',
      () => {
        TestBuilder.it('codePush.restartApplication.checkPackages', true, async (done: Mocha.Done) => {
          try {
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

            const updatePath = await setupUpdateScenario(
              projectManager,
              targetPlatform,
              UpdateNotifyApplicationReady,
              'Update 1',
            );

            ServerUtil.updatePackagePath = updatePath;
            projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
            await ServerUtil.expectTestMessages([
              new ServerUtil.AppMessage(ServerUtil.TestMessage.PENDING_PACKAGE, [null]),
              new ServerUtil.AppMessage(ServerUtil.TestMessage.CURRENT_PACKAGE, [null]),
              new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [
                ServerUtil.TestMessage.SYNC_UPDATE_INSTALLED,
              ]),
              new ServerUtil.AppMessage(ServerUtil.TestMessage.PENDING_PACKAGE, [
                ServerUtil.updateResponse.update_info.package_hash,
              ]),
              new ServerUtil.AppMessage(ServerUtil.TestMessage.CURRENT_PACKAGE, [null]),
              ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
            ]);

            /* restart the application */
            targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
            await ServerUtil.expectTestMessages([ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE]);

            done();
          } catch (e) {
            done(e);
          }
        });
      },
      ScenarioRestart,
    );

    TestBuilder.describe('#codePush.restartApplication.2x', () => {
      TestBuilder.it(
        "blocks when a restart is in progress and doesn't crash if there is a pending package",
        false,
        async (done: Mocha.Done) => {
          try {
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };
            await setupTestRunScenario(projectManager, targetPlatform, ScenarioInstallRestart2x);

            const updatePath = await setupUpdateScenario(projectManager, targetPlatform, UpdateDeviceReady, 'Update 1');

            ServerUtil.updatePackagePath = updatePath;
            projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
            await ServerUtil.expectTestMessages([
              ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
              ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED,
              ServerUtil.TestMessage.UPDATE_INSTALLED,
              ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
            ]);

            done();
          } catch (e) {
            done(e);
          }
        },
      );

      TestBuilder.it("doesn't block when the restart is ignored", false, async (done: Mocha.Done) => {
        try {
          ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };
          await setupTestRunScenario(projectManager, targetPlatform, ScenarioRestart2x);

          const updatePath = await setupUpdateScenario(projectManager, targetPlatform, UpdateDeviceReady, 'Update 1');

          ServerUtil.updatePackagePath = updatePath;
          projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
          await ServerUtil.expectTestMessages([
            ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
            ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED,
            ServerUtil.TestMessage.UPDATE_INSTALLED,
            ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
          ]);

          done();
        } catch (e) {
          done(e);
        }
      });
    });

    TestBuilder.describe('#window.codePush.sync', () => {
      // We test the functionality with sync twice--first, with sync only called once,
      // then, with sync called again while the first sync is still running.
      TestBuilder.describe(
        '#window.codePush.sync 1x',
        () => {
          // Tests where sync is called just once
          TestBuilder.it('window.codePush.sync.noupdate', false, async (done: Mocha.Done) => {
            try {
              const noUpdateResponse = ServerUtil.createDefaultResponse();
              noUpdateResponse.is_available = false;
              noUpdateResponse.target_binary_range = '0.0.1';
              ServerUtil.updateResponse = { update_info: noUpdateResponse };

              projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
              await ServerUtil.expectTestMessages([
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [ServerUtil.TestMessage.SYNC_UP_TO_DATE]),
              ]);

              done();
            } catch (e) {
              done(e);
            }
          });

          TestBuilder.it('window.codePush.sync.checkerror', false, async (done: Mocha.Done) => {
            try {
              ServerUtil.updateResponse = 'invalid {{ json';

              projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
              await ServerUtil.expectTestMessages([
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [ServerUtil.TestMessage.SYNC_ERROR]),
              ]);

              done();
            } catch (e) {
              done(e);
            }
          });

          TestBuilder.it('window.codePush.sync.downloaderror', false, async (done: Mocha.Done) => {
            try {
              const invalidUrlResponse = ServerUtil.createUpdateResponse();
              invalidUrlResponse.download_url = `http://${path.join(TestConfig.templatePath, 'invalid_path.zip')}`;
              ServerUtil.updateResponse = { update_info: invalidUrlResponse };

              projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
              await ServerUtil.expectTestMessages([
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [ServerUtil.TestMessage.SYNC_ERROR]),
              ]);

              done();
            } catch (e) {
              done(e);
            }
          });

          TestBuilder.it('window.codePush.sync.dorevert', false, async (done: Mocha.Done) => {
            try {
              ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

              /* create an update */
              const updatePath = await setupUpdateScenario(
                projectManager,
                targetPlatform,
                UpdateDeviceReady,
                'Update 1 (bad update)',
              );

              ServerUtil.updatePackagePath = updatePath;
              projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
              await ServerUtil.expectTestMessages([ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE]);

              targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
              await ServerUtil.expectTestMessages([
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [ServerUtil.TestMessage.SYNC_UP_TO_DATE]),
              ]);

              done();
            } catch (e) {
              done(e);
            }
          });

          TestBuilder.it('window.codePush.sync.update', false, async (done: Mocha.Done) => {
            try {
              ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

              /* create an update */
              const updatePath = await setupUpdateScenario(
                projectManager,
                targetPlatform,
                UpdateSync,
                'Update 1 (good update)',
              );

              ServerUtil.updatePackagePath = updatePath;
              projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
              await ServerUtil.expectTestMessages([
                ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [ServerUtil.TestMessage.SYNC_UP_TO_DATE]),
              ]);

              // restart the app and make sure it didn't roll out!
              const noUpdateResponse = ServerUtil.createDefaultResponse();
              noUpdateResponse.is_available = false;
              noUpdateResponse.target_binary_range = '0.0.1';
              ServerUtil.updateResponse = { update_info: noUpdateResponse };
              targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
              await ServerUtil.expectTestMessages([
                ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [ServerUtil.TestMessage.SYNC_UP_TO_DATE]),
              ]);

              done();
            } catch (e) {
              done(e);
            }
          });
        },
        ScenarioSync1x,
      );

      TestBuilder.describe(
        '#window.codePush.sync 2x',
        () => {
          // Tests where sync is called again before the first sync finishes
          TestBuilder.it('window.codePush.sync.2x.noupdate', false, async (done: Mocha.Done) => {
            try {
              const noUpdateResponse = ServerUtil.createDefaultResponse();
              noUpdateResponse.is_available = false;
              noUpdateResponse.target_binary_range = '0.0.1';
              ServerUtil.updateResponse = { update_info: noUpdateResponse };

              projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
              await ServerUtil.expectTestMessages([
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [
                  ServerUtil.TestMessage.SYNC_IN_PROGRESS,
                ]),
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [ServerUtil.TestMessage.SYNC_UP_TO_DATE]),
              ]);

              done();
            } catch (e) {
              done(e);
            }
          });

          TestBuilder.it('window.codePush.sync.2x.checkerror', false, async (done: Mocha.Done) => {
            try {
              ServerUtil.updateResponse = 'invalid {{ json';

              projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
              await ServerUtil.expectTestMessages([
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [
                  ServerUtil.TestMessage.SYNC_IN_PROGRESS,
                ]),
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [ServerUtil.TestMessage.SYNC_ERROR]),
              ]);

              done();
            } catch (e) {
              done(e);
            }
          });

          TestBuilder.it('window.codePush.sync.2x.downloaderror', false, async (done: Mocha.Done) => {
            try {
              const invalidUrlResponse = ServerUtil.createUpdateResponse();
              invalidUrlResponse.download_url = `http://${path.join(TestConfig.templatePath, 'invalid_path.zip')}`;
              ServerUtil.updateResponse = { update_info: invalidUrlResponse };

              projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
              await ServerUtil.expectTestMessages([
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [
                  ServerUtil.TestMessage.SYNC_IN_PROGRESS,
                ]),
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [ServerUtil.TestMessage.SYNC_ERROR]),
              ]);

              done();
            } catch (e) {
              done(e);
            }
          });

          TestBuilder.it('window.codePush.sync.2x.dorevert', false, async (done: Mocha.Done) => {
            try {
              ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

              /* create an update */
              const updatePath = await setupUpdateScenario(
                projectManager,
                targetPlatform,
                UpdateDeviceReady,
                'Update 1 (bad update)',
              );

              ServerUtil.updatePackagePath = updatePath;
              projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
              await ServerUtil.expectTestMessages([
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [
                  ServerUtil.TestMessage.SYNC_IN_PROGRESS,
                ]),
                ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
              ]);

              targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
              await ServerUtil.expectTestMessages([
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [
                  ServerUtil.TestMessage.SYNC_IN_PROGRESS,
                ]),
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [ServerUtil.TestMessage.SYNC_UP_TO_DATE]),
              ]);

              done();
            } catch (e) {
              done(e);
            }
          });

          TestBuilder.it('window.codePush.sync.2x.update', true, async (done: Mocha.Done) => {
            try {
              ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

              /* create an update */
              const updatePath = await setupUpdateScenario(
                projectManager,
                targetPlatform,
                UpdateSync2x,
                'Update 1 (good update)',
              );

              ServerUtil.updatePackagePath = updatePath;
              projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
              await ServerUtil.expectTestMessages([
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [
                  ServerUtil.TestMessage.SYNC_IN_PROGRESS,
                ]),
                ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [
                  ServerUtil.TestMessage.SYNC_IN_PROGRESS,
                ]),
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [ServerUtil.TestMessage.SYNC_UP_TO_DATE]),
              ]);

              // restart the app and make sure it didn't roll out!
              const noUpdateResponse = ServerUtil.createDefaultResponse();
              noUpdateResponse.is_available = false;
              noUpdateResponse.target_binary_range = '0.0.1';
              ServerUtil.updateResponse = { update_info: noUpdateResponse };
              targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
              await ServerUtil.expectTestMessages([
                ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [
                  ServerUtil.TestMessage.SYNC_IN_PROGRESS,
                ]),
                new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [ServerUtil.TestMessage.SYNC_UP_TO_DATE]),
              ]);

              done();
            } catch (e) {
              done(e);
            }
          });
        },
        ScenarioSync2x,
      );
    });

    TestBuilder.describe(
      '#window.codePush.sync restart 2x',
      () => {
        // Regression test: a sync() called again while a previous ON_NEXT_RESTART install is
        // still pending (i.e. no actual restart happened in between) must report UPDATE_INSTALLED,
        // not UP_TO_DATE. getCurrentPackage().isPending must reflect that pending state.
        TestBuilder.it('window.codePush.sync.restart2x.stillpending', false, async (done: Mocha.Done) => {
          try {
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

            const updatePath = await setupUpdateScenario(
              projectManager,
              targetPlatform,
              UpdateDeviceReady,
              'Update 1 (good update)',
            );

            ServerUtil.updatePackagePath = updatePath;
            projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
            await ServerUtil.expectTestMessages([
              new ServerUtil.AppMessage(ServerUtil.TestMessage.PENDING_PACKAGE, [null]),
              new ServerUtil.AppMessage(ServerUtil.TestMessage.CURRENT_PACKAGE, [null]),
              new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [
                ServerUtil.TestMessage.SYNC_UPDATE_INSTALLED,
              ]),
              new ServerUtil.AppMessage(ServerUtil.TestMessage.PENDING_PACKAGE, [
                ServerUtil.updateResponse.update_info.package_hash,
              ]),
              new ServerUtil.AppMessage(ServerUtil.TestMessage.CURRENT_PACKAGE, [null]),
              new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [
                ServerUtil.TestMessage.SYNC_UPDATE_INSTALLED,
              ]),
            ]);

            done();
          } catch (e) {
            done(e);
          }
        });
      },
      ScenarioSyncRestart2x,
    );

    TestBuilder.describe('#window.codePush.sync minimum background duration tests', () => {
      TestBuilder.it('defaults to no minimum for Resume mode', false, async (done: Mocha.Done) => {
        try {
          ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

          await setupTestRunScenario(projectManager, targetPlatform, ScenarioSyncResume);

          const updatePath = await setupUpdateScenario(
            projectManager,
            targetPlatform,
            UpdateSync,
            'Update 1 (good update)',
          );

          ServerUtil.updatePackagePath = updatePath;
          projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
          await ServerUtil.expectTestMessages([
            new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [
              ServerUtil.TestMessage.SYNC_UPDATE_INSTALLED,
            ]),
          ]);

          const noUpdateResponse = ServerUtil.createDefaultResponse();
          noUpdateResponse.is_available = false;
          noUpdateResponse.target_binary_range = '0.0.1';
          ServerUtil.updateResponse = { update_info: noUpdateResponse };
          await resumeApplicationAndExpectTestMessages(targetPlatform, [
            ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
            new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [ServerUtil.TestMessage.SYNC_UP_TO_DATE]),
          ]);

          done();
        } catch (e) {
          done(e);
        }
      });

      TestBuilder.it('min background duration 5s for Resume mode', false, async (done: Mocha.Done) => {
        try {
          ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

          await setupTestRunScenario(projectManager, targetPlatform, ScenarioSyncResumeDelay);

          const updatePath = await setupUpdateScenario(
            projectManager,
            targetPlatform,
            UpdateSync,
            'Update 1 (good update)',
          );

          ServerUtil.updatePackagePath = updatePath;
          projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
          await ServerUtil.expectTestMessages([
            new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [
              ServerUtil.TestMessage.SYNC_UPDATE_INSTALLED,
            ]),
          ]);

          const noUpdateResponse = ServerUtil.createDefaultResponse();
          noUpdateResponse.is_available = false;
          noUpdateResponse.target_binary_range = '0.0.1';
          ServerUtil.updateResponse = { update_info: noUpdateResponse };
          await targetPlatform.getEmulatorManager().resumeApplication(TestConfig.TestNamespace, 3 * 1000);

          await resumeApplicationAndExpectTestMessages(
            targetPlatform,
            [
              ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
              new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [ServerUtil.TestMessage.SYNC_UP_TO_DATE]),
            ],
            6 * 1000,
          );

          done();
        } catch (e) {
          done(e);
        }
      });

      TestBuilder.it('defaults to no minimum for Suspend mode', false, async (done: Mocha.Done) => {
        try {
          ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

          await setupTestRunScenario(projectManager, targetPlatform, ScenarioSyncSuspend);

          const updatePath = await setupUpdateScenario(
            projectManager,
            targetPlatform,
            UpdateSync,
            'Update 1 (good update)',
          );

          ServerUtil.updatePackagePath = updatePath;
          projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
          await ServerUtil.expectTestMessages([
            new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [
              ServerUtil.TestMessage.SYNC_UPDATE_INSTALLED,
            ]),
          ]);

          const noUpdateResponse = ServerUtil.createDefaultResponse();
          noUpdateResponse.is_available = false;
          noUpdateResponse.target_binary_range = '0.0.1';
          ServerUtil.updateResponse = { update_info: noUpdateResponse };
          await resumeApplicationAndExpectTestMessages(targetPlatform, [
            ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
            new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [ServerUtil.TestMessage.SYNC_UP_TO_DATE]),
          ]);

          done();
        } catch (e) {
          done(e);
        }
      });

      TestBuilder.it('min background duration 5s for Suspend mode', false, async (done: Mocha.Done) => {
        try {
          ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

          await setupTestRunScenario(projectManager, targetPlatform, ScenarioSyncSuspendDelay);

          const updatePath = await setupUpdateScenario(
            projectManager,
            targetPlatform,
            UpdateSync,
            'Update 1 (good update)',
          );

          ServerUtil.updatePackagePath = updatePath;
          projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
          await ServerUtil.expectTestMessages([
            new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [
              ServerUtil.TestMessage.SYNC_UPDATE_INSTALLED,
            ]),
          ]);

          const noUpdateResponse = ServerUtil.createDefaultResponse();
          noUpdateResponse.is_available = false;
          noUpdateResponse.target_binary_range = '0.0.1';
          ServerUtil.updateResponse = { update_info: noUpdateResponse };
          await targetPlatform.getEmulatorManager().resumeApplication(TestConfig.TestNamespace, 3 * 1000);

          await resumeApplicationAndExpectTestMessages(
            targetPlatform,
            [
              ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
              new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [ServerUtil.TestMessage.SYNC_UP_TO_DATE]),
            ],
            6 * 1000,
          );

          done();
        } catch (e) {
          done(e);
        }
      });

      TestBuilder.it('has no effect on restart', false, async (done: Mocha.Done) => {
        try {
          ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

          await setupTestRunScenario(projectManager, targetPlatform, ScenarioSyncRestartDelay);

          const updatePath = await setupUpdateScenario(
            projectManager,
            targetPlatform,
            UpdateSync,
            'Update 1 (good update)',
          );

          ServerUtil.updatePackagePath = updatePath;
          projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
          await ServerUtil.expectTestMessages([
            new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [
              ServerUtil.TestMessage.SYNC_UPDATE_INSTALLED,
            ]),
          ]);

          const noUpdateResponse = ServerUtil.createDefaultResponse();
          noUpdateResponse.is_available = false;
          noUpdateResponse.target_binary_range = '0.0.1';
          ServerUtil.updateResponse = { update_info: noUpdateResponse };
          targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
          await ServerUtil.expectTestMessages([
            ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
            new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [ServerUtil.TestMessage.SYNC_UP_TO_DATE]),
          ]);

          done();
        } catch (e) {
          done(e);
        }
      });
    });

    TestBuilder.describe('#window.codePush.sync mandatory install mode tests', () => {
      TestBuilder.it('defaults to IMMEDIATE', false, async (done: Mocha.Done) => {
        try {
          ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(true, targetPlatform) };

          await setupTestRunScenario(projectManager, targetPlatform, ScenarioSyncMandatoryDefault);

          const updatePath = await setupUpdateScenario(
            projectManager,
            targetPlatform,
            UpdateDeviceReady,
            'Update 1 (good update)',
          );

          ServerUtil.updatePackagePath = updatePath;
          projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
          await ServerUtil.expectTestMessages([ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE]);

          done();
        } catch (e) {
          done(e);
        }
      });

      TestBuilder.it(
        'works correctly when update is mandatory and mandatory install mode is Resume',
        false,
        async (done: Mocha.Done) => {
          try {
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(true, targetPlatform) };

            await setupTestRunScenario(projectManager, targetPlatform, ScenarioSyncMandatoryResume);

            const updatePath = await setupUpdateScenario(
              projectManager,
              targetPlatform,
              UpdateDeviceReady,
              'Update 1 (good update)',
            );

            ServerUtil.updatePackagePath = updatePath;
            projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
            await ServerUtil.expectTestMessages([
              new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [
                ServerUtil.TestMessage.SYNC_UPDATE_INSTALLED,
              ]),
            ]);

            const noUpdateResponse = ServerUtil.createDefaultResponse();
            noUpdateResponse.is_available = false;
            noUpdateResponse.target_binary_range = '0.0.1';
            ServerUtil.updateResponse = { update_info: noUpdateResponse };
            await resumeApplicationAndExpectTestMessages(
              targetPlatform,
              [ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE],
              5 * 1000,
            );

            done();
          } catch (e) {
            done(e);
          }
        },
      );

      TestBuilder.it(
        'works correctly when update is mandatory and mandatory install mode is Suspend',
        false,
        async (done: Mocha.Done) => {
          try {
            ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(true, targetPlatform) };

            await setupTestRunScenario(projectManager, targetPlatform, ScenarioSyncMandatorySuspend);

            const updatePath = await setupUpdateScenario(
              projectManager,
              targetPlatform,
              UpdateDeviceReady,
              'Update 1 (good update)',
            );

            ServerUtil.updatePackagePath = updatePath;
            projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
            await ServerUtil.expectTestMessages([
              new ServerUtil.AppMessage(ServerUtil.TestMessage.SYNC_STATUS, [
                ServerUtil.TestMessage.SYNC_UPDATE_INSTALLED,
              ]),
            ]);

            const noUpdateResponse = ServerUtil.createDefaultResponse();
            noUpdateResponse.is_available = false;
            noUpdateResponse.target_binary_range = '0.0.1';
            ServerUtil.updateResponse = { update_info: noUpdateResponse };
            await resumeApplicationAndExpectTestMessages(targetPlatform, [
              ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
            ]);

            done();
          } catch (e) {
            done(e);
          }
        },
      );

      TestBuilder.it('has no effect on updates that are not mandatory', false, async (done: Mocha.Done) => {
        try {
          ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };

          await setupTestRunScenario(projectManager, targetPlatform, ScenarioSyncMandatoryRestart);

          const updatePath = await setupUpdateScenario(
            projectManager,
            targetPlatform,
            UpdateDeviceReady,
            'Update 1 (good update)',
          );

          ServerUtil.updatePackagePath = updatePath;
          projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
          await ServerUtil.expectTestMessages([ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE]);

          done();
        } catch (e) {
          done(e);
        }
      });
    });

    TestBuilder.describe('#codePush.disallowRestart', () => {
      TestBuilder.it('disallowRestart with IMMEDIATE install mode', false, async (done: Mocha.Done) => {
        try {
          ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };
          await setupTestRunScenario(projectManager, targetPlatform, ScenarioDisallowRestartImmediate);

          const updatePath = await setupUpdateScenario(
            projectManager,
            targetPlatform,
            UpdateNotifyApplicationReady,
            'Update 1',
          );

          ServerUtil.updatePackagePath = updatePath;
          projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
          await ServerUtil.expectTestMessages([
            ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
            ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED,
            ServerUtil.TestMessage.UPDATE_INSTALLED,
            ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE,
          ]);

          done();
        } catch (e) {
          done(e);
        }
      });

      TestBuilder.it('disallowRestart with ON_NEXT_RESUME install mode', false, async (done: Mocha.Done) => {
        try {
          ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };
          await setupTestRunScenario(projectManager, targetPlatform, ScenarioDisallowRestartOnResume);

          const updatePath = await setupUpdateScenario(projectManager, targetPlatform, UpdateDeviceReady, 'Update 1');

          ServerUtil.updatePackagePath = updatePath;
          projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
          await ServerUtil.expectTestMessages([
            ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
            ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED,
            ServerUtil.TestMessage.UPDATE_INSTALLED,
          ]);

          /* resume the application */
          await targetPlatform.getEmulatorManager().resumeApplication(TestConfig.TestNamespace);

          /* restart the application */
          targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
          await ServerUtil.expectTestMessages([ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE]);

          done();
        } catch (e) {
          done(e);
        }
      });

      TestBuilder.it('disallowRestart with ON_NEXT_SUSPEND install mode', false, async (done: Mocha.Done) => {
        try {
          ServerUtil.updateResponse = { update_info: ServerUtil.createUpdateResponse(false, targetPlatform) };
          await setupTestRunScenario(projectManager, targetPlatform, ScenarioDisallowRestartOnSuspend);

          const updatePath = await setupUpdateScenario(projectManager, targetPlatform, UpdateDeviceReady, 'Update 1');

          ServerUtil.updatePackagePath = updatePath;
          projectManager.runApplication(TestConfig.testRunDirectory, targetPlatform);
          await ServerUtil.expectTestMessages([
            ServerUtil.TestMessage.CHECK_UPDATE_AVAILABLE,
            ServerUtil.TestMessage.DOWNLOAD_SUCCEEDED,
            ServerUtil.TestMessage.UPDATE_INSTALLED,
          ]);

          /* resume the application */
          await targetPlatform.getEmulatorManager().resumeApplication(TestConfig.TestNamespace);

          /* restart the application */
          targetPlatform.getEmulatorManager().restartApplication(TestConfig.TestNamespace);
          await ServerUtil.expectTestMessages([ServerUtil.TestMessage.DEVICE_READY_AFTER_UPDATE]);

          done();
        } catch (e) {
          done(e);
        }
      });
    });
  },
);
