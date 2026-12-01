import { describe, expect, it, vi } from 'vitest';
import {
  ATSPI_ACTION,
  AtspiBus,
  walkAtspi,
  type AtspiRef,
} from './linuxAtspiBus.js';

const ref = (path: string): AtspiRef => ({ destination: ':1.20', path });
const tree: Record<string, string[]> = {
  '/app': ['/a', '/b'],
  '/a': ['/a1'],
  '/a1': [],
  '/b': [],
};

describe('AtspiBus.actionNames', () => {
  function fixture() {
    // Exercise the typed read without opening a native D-Bus connection.
    const bus = Object.create(AtspiBus.prototype) as AtspiBus;
    const call = vi.spyOn(bus, 'call');
    return { bus, call };
  }

  it('keeps populated action names without extra reads', async () => {
    const { bus, call } = fixture();
    call.mockResolvedValue([
      ['press', '', ''],
      ['showContextMenu', '', ''],
    ]);
    await expect(bus.actionNames(ref('/button'))).resolves.toEqual([
      'press',
      'showContextMenu',
    ]);
    expect(call).toHaveBeenCalledExactlyOnceWith({
      ...ref('/button'),
      interface: ATSPI_ACTION,
      member: 'GetActions',
    });
  });

  it('reads missing names by their original indices without changing action order', async () => {
    const { bus, call } = fixture();
    call.mockResolvedValueOnce([
      ['', '', ''],
      ['showContextMenu', '', ''],
      ['', '', ''],
    ]);
    call.mockImplementation(async ({ member, body }) => {
      expect(member).toBe('GetName');
      return body?.[0] === 0 ? 'press' : 'activate';
    });
    await expect(bus.actionNames(ref('/button'))).resolves.toEqual([
      'press',
      'showContextMenu',
      'activate',
    ]);
    expect(call.mock.calls.slice(1).map(([message]) => message)).toEqual([
      {
        ...ref('/button'),
        interface: ATSPI_ACTION,
        member: 'GetName',
        signature: 'i',
        body: [0],
      },
      {
        ...ref('/button'),
        interface: ATSPI_ACTION,
        member: 'GetName',
        signature: 'i',
        body: [2],
      },
    ]);
  });

  it('does not invent a name when the fallback also returns an empty string', async () => {
    const { bus, call } = fixture();
    call.mockResolvedValueOnce([['', '', '']]).mockResolvedValueOnce('');
    await expect(bus.actionNames(ref('/button'))).resolves.toEqual(['']);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('rejects a malformed fallback reply', async () => {
    const { bus, call } = fixture();
    call.mockResolvedValueOnce([['', '', '']]).mockResolvedValueOnce(12);
    await expect(bus.actionNames(ref('/button'))).rejects.toThrow(
      'accessibility_invalid_reply'
    );
  });

  it('propagates a failed fallback read without retrying it', async () => {
    const { bus, call } = fixture();
    const error = new Error('accessibility_dbus_error');
    call.mockResolvedValueOnce([['', '', '']]).mockRejectedValueOnce(error);
    await expect(bus.actionNames(ref('/button'))).rejects.toBe(error);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('accepts an empty action list without fallback calls', async () => {
    const { bus, call } = fixture();
    call.mockResolvedValueOnce([]);
    await expect(bus.actionNames(ref('/button'))).resolves.toEqual([]);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it.each([
    null,
    Array.from({ length: 65 }, () => ['press', '', '']),
    [['press']],
    [[12, '', '']],
  ])('continues rejecting malformed action lists: %j', async (value) => {
    const { bus, call } = fixture();
    call.mockResolvedValueOnce(value);
    await expect(bus.actionNames(ref('/button'))).rejects.toThrow(
      'accessibility_invalid_reply'
    );
  });
});

describe('walkAtspi', () => {
  it('omits a node whose visit returns null, with its subtree', async () => {
    const visited: string[] = [];
    const paths = await walkAtspi(ref('/app'), async ({ ref: node }) => {
      visited.push(node.path);
      if (node.path === '/a') return null;
      return { value: node.path, children: tree[node.path]!.map(ref) };
    });
    expect(paths).toEqual(['/app', '/b']);
    expect(visited).not.toContain('/a1');
  });

  it('refuses to omit the root', async () => {
    await expect(walkAtspi(ref('/app'), async () => null)).rejects.toThrow(
      'accessibility_tree_invalid'
    );
  });
});
