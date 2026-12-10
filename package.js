Package.describe({
	name: "winstonpos:fibers",
	version: "0.0.1",
	summary: "",
	git: "",
	documentation: "README.md",
});

Package.onUse((api) => {
	api.versionsFrom("3.5.4");
	api.use("ecmascript");
	api.use("typescript");
	api.use("mongo");
	api.use("promise");
	// Weak: loads first where the app has it, so its hooks can be run in fibers (src/collection-hooks.ts).
	api.use("matb33:collection-hooks", "server", { weak: true });
	// Weak: loads first where the app has it, so HTTP.call answers synchronously in a fiber (src/http.ts).
	api.use("http", "server", { weak: true });
	api.mainModule("src/index.ts", "server");
});

Package.onTest((api) => {
	api.use("ecmascript");
	api.use("typescript");
	api.use("random");
	api.use("mongo");
	api.use("ddp");
	// Meteor.users exists before collection-hooks and this package load, as in the apps.
	api.use("accounts-base");
	api.use("meteortesting:mocha");
	// The packages the backoffice runs this package with.
	api.use("matb33:collection-hooks@2.1.0");
	api.use("cultofcoders:redis-oplog@3.0.1");
	api.use("winstonpos:fibers");
	api.mainModule("test/index.test.ts", "server");
});

Npm.depends({
	"@mrwinston/fibers": "0.2.0",
});
