const assert = require("node:assert/strict");
const { test } = require("node:test");
const { nodes } = require("../package.json")["node-red"];

test("the Node-RED entry point registers all Find My nodes and account routes", () => {
    const types = new Map();
    const routes = new Set();
    const RED = {
        settings: {},
        nodes: {
            registerType(name, constructor, options) {
                assert.equal(typeof constructor, "function");
                types.set(name, options);
            }
        },
        auth: {
            needsPermission(permission) {
                return permission;
            }
        },
        httpAdmin: {
            use(path, middleware) {
                assert.equal(path, "/apple-find-me-account/:id/verify");
                assert.equal(typeof middleware, "function");
            },
            get(path, permission, handler) {
                assert.equal(typeof handler, "function");
                routes.add(`GET ${path} ${permission}`);
            },
            post(path, permission, handler) {
                assert.equal(typeof handler, "function");
                routes.add(`POST ${path} ${permission}`);
            }
        }
    };

    require(`../${nodes["apple-find-me"]}`)(RED);

    assert.deepEqual(new Set(types.keys()), new Set([
        "apple-find-me-account",
        "apple-find-me",
        "apple-find-me-with-payload",
        "apple-find-me-playsound",
        "apple-find-me-sendmessage"
    ]));
    assert.equal(types.get("apple-find-me-account").credentials.password.type, "password");
    assert.deepEqual(routes, new Set([
        "GET /apple-find-me-account/:id/status apple-find-me-account.read",
        "POST /apple-find-me-account/:id/login apple-find-me-account.write",
        "POST /apple-find-me-account/:id/sms apple-find-me-account.write",
        "POST /apple-find-me-account/:id/verify apple-find-me-account.write"
    ]));
});
