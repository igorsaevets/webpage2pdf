import puppeteer from 'puppeteer-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as headless from '../src/engine/headless.js';

// A-11: the headless fallback renders addresses an AI agent sends, so Chrome's sandbox stays on. It is switched off
// only where Chrome cannot start with it: Linux as root, or when the user says so with WEBPAGE2PDF_CHROME_NO_SANDBOX=1.

const opts = {
  paper: 'a4' as const,
  landscape: false,
  viewportWidth: 1920,
  printBackground: true,
  displayHeaderFooter: false,
  timeoutMs: 30_000,
};

describe('A-11: headless Chrome keeps its sandbox', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.skipIf(!headless.findLocalChromeExecutable())('launches this machine\'s Chrome without --no-sandbox', async () => {
    let launchArgs: string[] | undefined;
    vi.spyOn(puppeteer, 'launch').mockImplementation(async (o) => {
      launchArgs = [...(o?.args ?? [])];
      throw new Error('launch stopped by the test');
    });
    const saved = process.env.WEBPAGE2PDF_CHROME_NO_SANDBOX;
    delete process.env.WEBPAGE2PDF_CHROME_NO_SANDBOX;
    try {
      // An IP literal of a public host: the address check passes without DNS, and the launch is stopped before any
      // page is fetched.
      await expect(headless.renderUrlHeadless('https://1.1.1.1/', opts)).rejects.toThrow('launch stopped by the test');
    } finally {
      if (saved !== undefined) process.env.WEBPAGE2PDF_CHROME_NO_SANDBOX = saved;
    }
    expect(launchArgs).toBeDefined();
    const isLinuxRoot = process.platform === 'linux' && process.getuid?.() === 0;
    if (!isLinuxRoot) {
      expect(launchArgs).not.toContain('--no-sandbox');
      expect(launchArgs).not.toContain('--disable-setuid-sandbox');
    }
  });

  it('decides the sandbox flags by platform, user and an explicit opt-out', () => {
    const args = headless.headlessChromeArgs;
    expect(typeof args).toBe('function');
    const noSandbox = (a: string[]) => a.includes('--no-sandbox');
    expect(noSandbox(args({}, 'win32', undefined))).toBe(false);
    expect(noSandbox(args({}, 'darwin', 501))).toBe(false);
    expect(noSandbox(args({}, 'linux', 1000))).toBe(false);
    // Chrome refuses to run as root with its sandbox on.
    expect(noSandbox(args({}, 'linux', 0))).toBe(true);
    // The user's explicit choice, e.g. a container without user namespaces.
    expect(noSandbox(args({ WEBPAGE2PDF_CHROME_NO_SANDBOX: '1' }, 'win32', undefined))).toBe(true);
    expect(noSandbox(args({ WEBPAGE2PDF_CHROME_NO_SANDBOX: '1' }, 'linux', 1000))).toBe(true);
    expect(noSandbox(args({ WEBPAGE2PDF_CHROME_NO_SANDBOX: '0' }, 'linux', 1000))).toBe(false);
    expect(noSandbox(args({ WEBPAGE2PDF_CHROME_NO_SANDBOX: '' }, 'win32', undefined))).toBe(false);
  });

  it('adds a way out to a launch error that names the sandbox', () => {
    const hint = headless.explainChromeLaunchError;
    expect(typeof hint).toBe('function');
    const sandboxErr = new Error(
      'Failed to launch the browser process!\n[0101/000000.000000:FATAL:zygote_host_impl_linux.cc(127)] No usable sandbox!',
    );
    expect(hint(sandboxErr).message).toContain('WEBPAGE2PDF_CHROME_NO_SANDBOX=1');
    expect(hint(sandboxErr, 'linux').message).toContain('#setting-up-chrome-linux-sandbox');
    const winErr = new Error('[24452:59820:0508/113713.058:ERROR:sandbox_win.cc(913)] Sandbox cannot access executable.');
    expect(hint(winErr, 'win32').message).toContain('#chrome-reports-sandbox-errors-on-windows');
    // pptr.dev's sandbox sections are for Linux and Windows: any other system gets the page, not the Linux section.
    const macErr = new Error('Failed to launch the browser process! sandbox initialization failed: Operation not permitted');
    expect(hint(macErr, 'darwin').message).toContain('https://pptr.dev/troubleshooting');
    expect(hint(macErr, 'darwin').message).not.toContain('linux');
    // An MCP client starts this server with the environment of its own configuration, not the user's shell.
    expect(hint(sandboxErr, 'linux').message).toContain('MCP client');
    expect(hint(sandboxErr, 'linux').message).toContain('restart');
    const otherErr = new Error('Failed to launch the browser process! spawn ENOENT');
    expect(hint(otherErr).message).toBe(otherErr.message);
  });
});
