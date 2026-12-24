/**
 * REMOTE_TEST_<name>: shorter waits and stand-ins for the tests. Read only inside Node's test runner, or with REMOTE_TEST=1
 * for the browser tests in apps/dashboard/tests, so a stray variable changes nothing on a real server.
 */
export const testValue = (name: string) =>
  process.env.NODE_TEST_CONTEXT || process.env.REMOTE_TEST === "1" ? process.env["REMOTE_TEST_" + name] : undefined;
