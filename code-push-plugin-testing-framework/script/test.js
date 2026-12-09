"use strict";
var ServerUtil = require("./serverUtil");
var testBuilder_1 = require("./testBuilder");
var TestConfig = require("./testConfig");
var testUtil_1 = require("./testUtil");
//////////////////////////////////////////////////////////////////////////////////////////
/**
 * Call this function to initialize the automated tests.
 */
function initializeTests(projectManager, supportedTargetPlatforms, describeTests) {
    // DETERMINE PLATFORMS TO TEST //
    /** The platforms to test on. */
    var targetPlatforms = [];
    supportedTargetPlatforms.forEach(function (supportedPlatform) {
        if (testUtil_1.TestUtil.readMochaCommandLineFlag(supportedPlatform.getCommandLineFlagName()))
            targetPlatforms.push(supportedPlatform);
    });
    // Log current configuration
    console.log("Initializing tests for " + testUtil_1.TestUtil.getPluginName());
    console.log(TestConfig.TestAppName + "\n" + TestConfig.TestNamespace);
    console.log("Testing " + TestConfig.pluginName + ".");
    targetPlatforms.forEach(function (platform) {
        console.log("On " + platform.getName());
    });
    console.log("test run directory = " + TestConfig.testRunDirectory);
    console.log("updates directory = " + TestConfig.updatesDirectory);
    if (TestConfig.onlyRunCoreTests)
        console.log("--only running core tests--");
    if (TestConfig.shouldSetup)
        console.log("--setting up--");
    if (TestConfig.restartEmulators)
        console.log("--restarting emulators--");
    // FUNCTIONS //
    function cleanupTest() {
        console.log("Cleaning up!");
        ServerUtil.updateResponse = undefined;
        ServerUtil.testMessageCallback = undefined;
        ServerUtil.updateCheckCallback = undefined;
        ServerUtil.testMessageResponse = undefined;
    }
    /**
     * Sets up tests for each platform.
     * Creates the test project directory and the test update directory.
     * Starts required emulators.
     */
    function setupTests() {
        it("sets up tests correctly", async function () {
            var setupStart = Date.now();
            async function createTestProjects() {
                console.log("Building test project.");
                var testProjectStart = Date.now();
                await createTestProject(TestConfig.testRunDirectory);
                console.log("[TIMING] createTestProject(testRunDirectory) took " + (Date.now() - testProjectStart) + "ms");
                console.log("Building update project.");
                var updateProjectStart = Date.now();
                await createTestProject(TestConfig.updatesDirectory);
                console.log("[TIMING] createTestProject(updatesDirectory) took " + (Date.now() - updateProjectStart) + "ms");
            }
            var promises = targetPlatforms.map(function (platform) {
                return platform.getEmulatorManager().bootEmulator(TestConfig.restartEmulators);
            });
            promises.push(createTestProjects());
            await Promise.all(promises);
            console.log("[TIMING] setupTests total took " + (Date.now() - setupStart) + "ms");
        });
    }
    /**
     * Creates a test project directory at the given path.
     */
    function createTestProject(directory) {
        return projectManager.setupProject(directory, TestConfig.templatePath, TestConfig.TestAppName, TestConfig.TestNamespace);
    }
    /**
     * Creates and runs the tests from the projectManager and TestBuilderDescribe objects passed to initializeTests.
     */
    function createAndRunTests(targetPlatform) {
        describe("CodePush", function () {
            before(async function () {
                var beforeStart = Date.now();
                ServerUtil.setupServer(targetPlatform);
                await targetPlatform.getEmulatorManager().uninstallApplication(TestConfig.TestNamespace);
                await projectManager.preparePlatform(TestConfig.testRunDirectory, targetPlatform);
                await projectManager.preparePlatform(TestConfig.updatesDirectory, targetPlatform);
                console.log("[TIMING] " + targetPlatform.getName() + " suite before() (uninstall + preparePlatform x2) took " + (Date.now() - beforeStart) + "ms");
            });
            after(async function () {
                ServerUtil.cleanupServer();
                await projectManager.cleanupAfterPlatform(TestConfig.testRunDirectory, targetPlatform);
                await projectManager.cleanupAfterPlatform(TestConfig.updatesDirectory, targetPlatform);
            });
            testBuilder_1.TestContext.projectManager = projectManager;
            testBuilder_1.TestContext.targetPlatform = targetPlatform;
            // Build the tests.
            describeTests(projectManager, targetPlatform);
        });
    }
    // BEGIN TESTING //
    describe("CodePush " + projectManager.getPluginName() + " Plugin", function () {
        this.timeout(100 * 60 * 1000);
        if (TestConfig.shouldSetup)
            describe("Setting Up For Tests", function () { return setupTests(); });
        else {
            targetPlatforms.forEach(function (platform) {
                var prefix = (TestConfig.onlyRunCoreTests ? "Core Tests " : "Tests ") + TestConfig.pluginName + " on ";
                describe(prefix + platform.getName(), function () { return createAndRunTests(platform); });
            });
        }
    });
}
exports.initializeTests = initializeTests;
