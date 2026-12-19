import { ColyseusTestServer, boot } from "@colyseus/testing";

import appConfig from "../src/app.config.js";

// One test server for every test file: booting appConfig twice in one mocha run breaks the second
// boot. Mocha's --exit tears it down at the end.
// The lobby fills for 25 s in play; a short fill keeps the room test quick.
process.env.COVERFALL_LOBBY_FILL_MS ??= "300";
let server: Promise<ColyseusTestServer<typeof appConfig>> | null = null;
export const testServer = () => (server ??= boot(appConfig));
