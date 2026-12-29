import { wrapPluginError } from './errors.ts';
import type { Callback, ImportRecord, LegacyPlugin } from './types.ts';

interface LegacyContext {
  pluginName: string;
  state: Record<string, unknown>;
}

function isPlainRecord(value: unknown): value is ImportRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Legacy callback-based import runner. Runs setup sequentially, processes one record
 * at a time through all plugins, then runs teardown in reverse order.
 */
export function runImport(
  plugins: LegacyPlugin[],
  records: ImportRecord[],
  callback: Callback<ImportRecord[]>,
): void {
  const contexts: LegacyContext[] = plugins.map((plugin) => ({
    pluginName: plugin.name,
    state: {},
  }));
  const started: number[] = [];
  const output: ImportRecord[] = [];
  let finished = false;

  const finish = (err: unknown, result?: ImportRecord[]) => {
    if (finished) return;
    finished = true;
    callback(err, result);
  };

  const runTeardown = (idx: number, firstErr: unknown) => {
    if (idx < 0) {
      if (firstErr !== null && firstErr !== undefined) {
        finish(firstErr);
      } else {
        finish(null, output);
      }
      return;
    }
    const pluginIndex = started[idx];
    const plugin = plugins[pluginIndex];
    const ctx = contexts[pluginIndex];
    if (!plugin.teardown) {
      runTeardown(idx - 1, firstErr);
      return;
    }
    try {
      plugin.teardown(ctx, (err) => {
        if (err !== null && err !== undefined) {
          finish(firstErr ?? wrapPluginError(err, { plugin: plugin.name, stage: 'teardown' }));
          return;
        }
        runTeardown(idx - 1, firstErr);
      });
    } catch (err) {
      finish(firstErr ?? wrapPluginError(err, { plugin: plugin.name, stage: 'teardown' }));
    }
  };

  const runRecord = (recordIndex: number, pluginIndex: number, current: ImportRecord) => {
    if (pluginIndex >= plugins.length) {
      output.push(current);
      nextRecord(recordIndex + 1);
      return;
    }
    const plugin = plugins[pluginIndex];
    const ctx = contexts[pluginIndex];
    try {
      plugin.process(current, ctx, (err, next) => {
        if (err !== null && err !== undefined) {
          runTeardown(
            started.length - 1,
            wrapPluginError(err, { plugin: plugin.name, stage: 'process', recordIndex }),
          );
          return;
        }
        if (next === null) {
          nextRecord(recordIndex + 1);
          return;
        }
        if (!isPlainRecord(next)) {
          runTeardown(
            started.length - 1,
            wrapPluginError(new TypeError('plugin must return a record object or null'), {
              plugin: plugin.name,
              stage: 'process',
              recordIndex,
            }),
          );
          return;
        }
        runRecord(recordIndex, pluginIndex + 1, next);
      });
    } catch (err) {
      runTeardown(
        started.length - 1,
        wrapPluginError(err, { plugin: plugin.name, stage: 'process', recordIndex }),
      );
    }
  };

  const nextRecord = (recordIndex: number) => {
    if (recordIndex >= records.length) {
      runTeardown(started.length - 1, null);
      return;
    }
    runRecord(recordIndex, 0, records[recordIndex]);
  };

  const runSetup = (pluginIndex: number) => {
    if (pluginIndex >= plugins.length) {
      nextRecord(0);
      return;
    }
    const plugin = plugins[pluginIndex];
    const ctx = contexts[pluginIndex];
    if (!plugin.setup) {
      started.push(pluginIndex);
      runSetup(pluginIndex + 1);
      return;
    }
    try {
      plugin.setup(ctx, (err) => {
        if (err !== null && err !== undefined) {
          runTeardown(
            started.length - 1,
            wrapPluginError(err, { plugin: plugin.name, stage: 'setup' }),
          );
          return;
        }
        started.push(pluginIndex);
        runSetup(pluginIndex + 1);
      });
    } catch (err) {
      runTeardown(
        started.length - 1,
        wrapPluginError(err, { plugin: plugin.name, stage: 'setup' }),
      );
    }
  };

  runSetup(0);
}
