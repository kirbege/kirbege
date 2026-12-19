/**
 * The version every Kirbege package is released at (they are released together, at one version).
 *
 * It is what a request to a billing provider or to the hub names in its User-Agent. Those headers each spelled
 * "0.1" by hand and stayed there through later releases, so a provider's support could not tell which release sent
 * a request. A test (version.test.ts) fails when this, a package's package.json and the CLI's VERSION disagree.
 */
export const KIRBEGE_VERSION = '0.2.2';
