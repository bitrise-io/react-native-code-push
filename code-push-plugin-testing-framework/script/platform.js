"use strict";
var child_process = require("child_process");
var delay = require("timers/promises").setTimeout;
var testUtil_1 = require("./testUtil");
//////////////////////////////////////////////////////////////////////////////////////////
// PLATFORMS
/**
 * Android implementations of IPlatform.
 */
var Android = (function () {
    function Android(emulatorManager) {
        this.emulatorManager = emulatorManager;
    }
    /**
     * Gets the platform name. (e.g. "android" for the Android platform).
     */
    Android.prototype.getName = function () {
        return "android";
    };
    /**
     * The command line flag used to determine whether or not this platform should run.
     * Runs when the flag is present, doesn't run otherwise.
     */
    Android.prototype.getCommandLineFlagName = function () {
        return "--android";
    };
    /**
     * Gets the server url used for testing.
     */
    Android.prototype.getServerUrl = function () {
        if (!this.serverUrl)
            this.serverUrl = process.env.ANDROID_SERVER ? process.env.ANDROID_SERVER : Android.DEFAULT_ANDROID_SERVER_URL;
        return this.serverUrl;
    };
    /**
     * Gets an IEmulatorManager that is used to control the emulator during the tests.
     */
    Android.prototype.getEmulatorManager = function () {
        return this.emulatorManager;
    };
    /**
     * Gets the default deployment key.
     */
    Android.prototype.getDefaultDeploymentKey = function () {
        return "mock-android-deployment-key";
    };
    Android.DEFAULT_ANDROID_SERVER_URL = "http://10.0.2.2:3001";
    return Android;
}());
exports.Android = Android;
/**
 * IOS implementation of IPlatform.
 */
var IOS = (function () {
    function IOS(emulatorManager) {
        this.emulatorManager = emulatorManager;
    }
    /**
     * Gets the platform name. (e.g. "android" for the Android platform).
     */
    IOS.prototype.getName = function () {
        return "ios";
    };
    /**
     * The command line flag used to determine whether or not this platform should run.
     * Runs when the flag is present, doesn't run otherwise.
     */
    IOS.prototype.getCommandLineFlagName = function () {
        return "--ios";
    };
    /**
     * Gets the server url used for testing.
     */
    IOS.prototype.getServerUrl = function () {
        if (!this.serverUrl)
            this.serverUrl = process.env.IOS_SERVER ? process.env.IOS_SERVER : IOS.DEFAULT_IOS_SERVER_URL;

        return this.serverUrl;
    };
    /**
     * Gets an IEmulatorManager that is used to control the emulator during the tests.
     */
    IOS.prototype.getEmulatorManager = function () {
        return this.emulatorManager;
    };
    /**
     * Gets the default deployment key.
     */
    IOS.prototype.getDefaultDeploymentKey = function () {
        return "mock-ios-deployment-key";
    };
    IOS.DEFAULT_IOS_SERVER_URL = "http://127.0.0.1:3000";
    return IOS;
}());
exports.IOS = IOS;
//////////////////////////////////////////////////////////////////////////////////////////
// EMULATOR MANAGERS
// bootEmulatorInternal constants
var emulatorMaxReadyAttempts = 50;
var emulatorReadyCheckDelayMs = 5 * 1000;

/**
 * Checks whether an Android app is currently running via "pidof". Exit code 1 means the
 * process wasn't found, which is the expected (non-error) outcome most of the time while
 * polling for teardown - any other failure (e.g. adb/device unavailable) is a genuine
 * problem and must not be silently treated as "the app stopped". Calls child_process
 * directly instead of going through TestUtil.getProcessOutput, since that helper treats
 * every non-zero exit as an error and logs it - which would spam the console with an
 * "error" on every single poll where the app has (expectedly) already stopped.
 */
function isAndroidAppRunning(appId) {
    return new Promise(function (resolve, reject) {
        child_process.exec("adb shell pidof " + appId, function (error) {
            if (!error) {
                resolve(true);
            } else if (error.code === 1) {
                resolve(false);
            } else {
                reject(error);
            }
        });
    });
}

async function waitForAndroidAppToStop(appId, maxWaitMs) {
    var pollIntervalMs = 200;
    var start = Date.now();
    while (true) {
        var isRunning = await isAndroidAppRunning(appId);
        if (!isRunning || Date.now() - start >= maxWaitMs) {
            return;
        }
        await new Promise(function (resolve) { setTimeout(resolve, pollIntervalMs); });
    }
}
/**
 * Helper function for EmulatorManager implementations to use to boot an emulator with a given platformName and check, start, and kill methods.
 */
async function bootEmulatorInternal(platformName, restartEmulators, targetEmulator, checkEmulator, startEmulator, killEmulator) {
    var bootStart = Date.now();
    console.log("Setting up " + platformName + " emulator.");
    // Called to check if the emulator for the platform is initialized.
    async function isEmulatorReady() {
        console.log("Checking if " + platformName + " emulator is ready yet...");
        try {
            // Dummy command that succeeds if emulator is ready and fails otherwise.
            await checkEmulator(targetEmulator);
            return true;
        }
        catch (error) {
            console.info(error);
            console.log(platformName + " emulator is not ready yet!");
            return false;
        }
    }
    // Checks until the emulator is ready, and fails after emulatorMaxReadyAttempts.
    async function waitForEmulatorReady() {
        for (var attempt = 1; attempt <= emulatorMaxReadyAttempts; attempt++) {
            await delay(emulatorReadyCheckDelayMs);
            if (await isEmulatorReady()) {
                return;
            }
        }
        console.log(platformName + " emulator is not ready after " + emulatorMaxReadyAttempts + " attempts, abort.");
        throw new Error(platformName + " emulator failed to boot.");
    }
    async function startEmulatorAndWait() {
        console.log("Booting " + platformName + " emulator named " + targetEmulator + ".");
        // The start command can return before the emulator is ready, so only its failure ends the wait early.
        var startFailure = startEmulator(targetEmulator).then(function () { return new Promise(function () { }); }, function (error) {
            console.log(error);
            throw error;
        });
        await Promise.race([waitForEmulatorReady(), startFailure]);
    }
    try {
        if (restartEmulators) {
            console.log("Killing " + platformName + " emulator.");
            await killEmulator().catch(function () { return null; });
            await startEmulatorAndWait();
        }
        else if (!(await isEmulatorReady())) {
            await startEmulatorAndWait();
        }
        console.log(platformName + " emulator is ready!");
        console.log("[TIMING] " + platformName + " bootEmulator took " + (Date.now() - bootStart) + "ms");
    }
    catch (error) {
        console.log("[TIMING] " + platformName + " bootEmulator FAILED after " + (Date.now() - bootStart) + "ms");
        throw error;
    }
}
var AndroidEmulatorManager = (function () {
    function AndroidEmulatorManager() {
    }
    /**
     * Returns the target emulator, which is specified through the command line.
     */
    AndroidEmulatorManager.prototype.getTargetEmulator = async function () {
        if (this.targetEmulator) {
            return this.targetEmulator;
        }
        let targetEmulator = process.env.ANDROID_EMU;
        if (!targetEmulator) {
            // If no Android simulator is specified, get the most recent Android simulator to run tests on.
            const devices = await testUtil_1.TestUtil.getProcessOutput("emulator -list-avds", { noLogCommand: true, noLogStdOut: true, noLogStdErr: true });
            const listOfDevices = devices.trim().split("\n");
            targetEmulator = listOfDevices[listOfDevices.length - 1];
        }
        this.targetEmulator = targetEmulator;
        console.log("Using Android simulator named " + this.targetEmulator);
        return this.targetEmulator;
    };
    /**
     * Boots the target emulator.
     */
    AndroidEmulatorManager.prototype.bootEmulator = async function (restartEmulators) {
        async function checkAndroidEmulator(androidEmulatorName) {
            // A command that does nothing but only succeeds if the emulator is running.
            // List all of the packages on the device.
            await testUtil_1.TestUtil.getProcessOutput("adb shell pm list packages", { noLogCommand: true, noLogStdOut: true, noLogStdErr: true });
        }
        function startAndroidEmulator(androidEmulatorName) {
            const androidEmulatorCommand = `emulator @${androidEmulatorName}`;
            let osSpecificCommand = "";
            if (process.platform === "darwin") {
                osSpecificCommand = `${androidEmulatorCommand} &`;
            } else {
                osSpecificCommand = `START /B ${androidEmulatorCommand}`;
            }
            return testUtil_1.TestUtil.getProcessOutput(osSpecificCommand, { noLogStdErr: true, timeout: 5000 });
        }
        async function killAndroidEmulator() {
            await testUtil_1.TestUtil.getProcessOutput("adb emu kill");
        }
        const targetEmulator = await this.getTargetEmulator();
        await bootEmulatorInternal("Android", restartEmulators, targetEmulator, checkAndroidEmulator, startAndroidEmulator, killAndroidEmulator);
    };
    /**
     * Launches an already installed application by app id.
     */
    AndroidEmulatorManager.prototype.launchInstalledApplication = async function (appId) {
        await testUtil_1.TestUtil.getProcessOutput("adb shell monkey -p " + appId + " -c android.intent.category.LAUNCHER 1");
    };
    /**
     * Ends a running application given its app id.
     */
    AndroidEmulatorManager.prototype.endRunningApplication = async function (appId) {
        var t0 = Date.now();
        await testUtil_1.TestUtil.getProcessOutput("adb shell am force-stop " + appId);
        var waitStart = Date.now();
        await waitForAndroidAppToStop(appId, 10000);
        console.log("[TIMING] android endRunningApplication: force-stop took " + (Date.now() - t0) + "ms, teardown wait took " + (Date.now() - waitStart) + "ms");
    };
    /**
     * Restarts an already installed application by app id.
     */
    AndroidEmulatorManager.prototype.restartApplication = async function (appId) {
        var t0 = Date.now();
        await this.endRunningApplication(appId);
        // Wait for a 1 second before restarting.
        await delay(1000);
        await this.launchInstalledApplication(appId);
        console.log("[TIMING] android restartApplication total took " + (Date.now() - t0) + "ms");
    };
    /**
     * Navigates away from the current app, waits for a delay (defaults to 1 second), then navigates to the specified app.
     */
    AndroidEmulatorManager.prototype.resumeApplication = async function (appId, delayBeforeResumingMs) {
        if (delayBeforeResumingMs === void 0) { delayBeforeResumingMs = 1000; }
        // Open a default Android app (for example, settings).
        await this.launchInstalledApplication("com.android.settings");
        console.log("Waiting for " + delayBeforeResumingMs + "ms before resuming the test application.");
        await delay(delayBeforeResumingMs);
        // Reopen the app.
        await this.launchInstalledApplication(appId);
    };
    /**
     * Prepares the emulator for a test.
     */
    AndroidEmulatorManager.prototype.prepareEmulatorForTest = async function (appId) {
        var t0 = Date.now();
        await this.endRunningApplication(appId);
        await commandWithCheckAppExistence("adb shell pm clear", appId);
        console.log("[TIMING] android prepareEmulatorForTest total took " + (Date.now() - t0) + "ms");
    };
    /**
     * Uninstalls the app from the emulator.
     */
    AndroidEmulatorManager.prototype.uninstallApplication = function (appId) {
        return commandWithCheckAppExistence("adb uninstall", appId);
    };
    return AndroidEmulatorManager;
}());
exports.AndroidEmulatorManager = AndroidEmulatorManager;
var IOSEmulatorManager = (function () {
    function IOSEmulatorManager() {
    }
    /**
     * Returns the target emulator, which is specified through the command line.
     */
    IOSEmulatorManager.prototype.getTargetEmulator = async function () {
        if (this.targetEmulator) {
            return this.targetEmulator;
        }
        let targetEmulator = process.env.IOS_EMU;
        if (!targetEmulator) {
            try {
                const bootedUdid = await testUtil_1.TestUtil.getProcessOutput("xcrun simctl getenv booted SIMULATOR_UDID", { noLogCommand: true, noLogStdOut: true, noLogStdErr: true });
                targetEmulator = bootedUdid.trim();
            } catch {
                // No simulator is currently booted - fall back to the most recent iOS simulator.
                const listOfDevicesWithDevicePairs = await testUtil_1.TestUtil.getProcessOutput("xcrun simctl list", { noLogCommand: true, noLogStdOut: true, noLogStdErr: true });
                const listOfDevices = listOfDevicesWithDevicePairs.slice(listOfDevicesWithDevicePairs.indexOf("-- iOS"), listOfDevicesWithDevicePairs.indexOf("-- tvOS"));
                const phoneDevice = /iPhone\ \S*\ ?.*?\(([0-9A-Z-]*)\)/g;
                const match = phoneDevice.exec(listOfDevices);
                targetEmulator = match[1];
            }
        }
        this.targetEmulator = targetEmulator;
        console.log("Using iOS simulator named " + this.targetEmulator);
        return this.targetEmulator;
    };
    /**
     * Boots the target emulator.
     */
    IOSEmulatorManager.prototype.bootEmulator = async function (restartEmulators) {
        async function checkIOSEmulator(iOSEmulatorId) {
            // A command that does nothing but only succeeds if the emulator is running.
            const simUdid = await testUtil_1.TestUtil.getProcessOutput("xcrun simctl getenv booted SIMULATOR_UDID", { noLogCommand: true, noLogStdOut: true, noLogStdErr: true });
            if (simUdid.trim() != iOSEmulatorId.trim()) {
                throw new Error('Waiting for device to boot');
            }
        }
        async function startIOSEmulator(iOSEmulatorId) {
            try {
                await testUtil_1.TestUtil.getProcessOutput("xcrun simctl boot " + iOSEmulatorId, { noLogStdErr: true });
            }
            catch (error) {
                // Booting an already booted device fails harmlessly. Anything else is a real failure.
                if (!/current state: Booted/.test(String(error) + String(error && error.stderr))) {
                    throw error;
                }
            }
        }
        async function killIOSEmulator() {
            await testUtil_1.TestUtil.getProcessOutput("xcrun simctl shutdown all");
        }
        const targetEmulator = await this.getTargetEmulator();
        await bootEmulatorInternal("iOS", restartEmulators, targetEmulator, checkIOSEmulator, startIOSEmulator, killIOSEmulator);
    };
    /**
     * Launches an already installed application by app id.
     */
    IOSEmulatorManager.prototype.launchInstalledApplication = async function (appId) {
        await testUtil_1.TestUtil.getProcessOutput("xcrun simctl launch booted " + appId, undefined);
    };
    /**
     * Ends a running application given its app id.
     */
    IOSEmulatorManager.prototype.endRunningApplication = async function (appId) {
        await testUtil_1.TestUtil.getProcessOutput("xcrun simctl terminate booted " + appId, undefined);
    };
    /**
     * Restarts an already installed application by app id.
     */
    IOSEmulatorManager.prototype.restartApplication = async function (appId) {
        await this.endRunningApplication(appId);
        // Wait for a second before restarting.
        await delay(1000);
        await this.launchInstalledApplication(appId);
    };
    /**
     * Navigates away from the current app, waits for a delay (defaults to 1 second), then navigates to the specified app.
     */
    IOSEmulatorManager.prototype.resumeApplication = async function (appId, delayBeforeResumingMs) {
        if (delayBeforeResumingMs === void 0) { delayBeforeResumingMs = 1000; }
        // Open a default iOS app (for example, settings).
        await this.launchInstalledApplication("com.apple.Preferences");
        console.log("Waiting for " + delayBeforeResumingMs + "ms before resuming the test application.");
        await delay(delayBeforeResumingMs);
        // Reopen the app.
        await this.launchInstalledApplication(appId);
    };
    /**
     * Prepares the emulator for a test.
     */
    IOSEmulatorManager.prototype.prepareEmulatorForTest = async function (appId) {
        var t0 = Date.now();
        try {
            await this.endRunningApplication(appId);
        }
        catch (error) {
            // `simctl terminate` fails when the app is not running, and that is the state this step wants.
            if (!/found nothing to terminate/.test(String(error && error.message))) {
                throw error;
            }
        }
        console.log("[TIMING] ios prepareEmulatorForTest total took " + (Date.now() - t0) + "ms");
    };
    /**
     * Uninstalls the app from the emulator.
     */
    IOSEmulatorManager.prototype.uninstallApplication = async function (appId) {
        await testUtil_1.TestUtil.getProcessOutput("xcrun simctl uninstall booted " + appId);
    };
    return IOSEmulatorManager;
}());
exports.IOSEmulatorManager = IOSEmulatorManager;

async function commandWithCheckAppExistence(command, appId) {
    const output = await testUtil_1.TestUtil.getProcessOutput("adb shell pm list packages", { noLogCommand: true, noLogStdOut: true, noLogStdErr: true });
    if (output.includes(appId)) {
        await testUtil_1.TestUtil.getProcessOutput(`${command} ${appId}`);
        return;
    }
    console.log(`Command "${command}" is skipped because the application has not yet been installed`)
}
