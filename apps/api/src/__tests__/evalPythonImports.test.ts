import { describe, expect, it } from 'vitest';
import { findInventedPythonImports, parsePythonImports } from '../services/evalPythonImports.js';
import { runDeterministicVerification } from '../services/evalVerifiers.js';

const PROJECT = {
  'app/__init__.py': '',
  'app/store.py': 'class Store:\n    pass\n\nLIMIT = 5\n',
  'app/api/__init__.py': 'from .routes import router\n',
  'app/api/routes.py': 'router = object()\n',
  'src/billing/totals.py': 'def total(rows):\n    return sum(rows)\n',
  'plugins/loader.py': 'def __getattr__(name):\n    return name\n',
  'requirements.txt': 'PyYAML==6.0\ngoogle-cloud-storage>=2 # files\n',
};

function check(content: string, path = 'app/main.py', allowedPackages: string[] = []) {
  const initial = new Map(Object.entries(PROJECT));
  const workspace = new Map([...initial, [path, content]]);
  return findInventedPythonImports({
    files: [{ path, content }],
    workspace,
    initial,
    allowedPackages,
  }).map((h) => `${h.category}:${h.symbolOrPackage}`);
}

describe('Python imports', () => {
  it('reads every form of import and ignores text that only looks like one', () => {
    const source = [
      '"""',
      'import fake_in_docstring',
      '"""',
      "note = 'import fake_in_string'  # import fake_in_comment",
      'import os, sys as system',
      'import a.b.c as abc; import d',
      'from x import (',
      '    one,  # first',
      '    two as deux,',
      ')',
      'from . import sibling',
      'from ..pkg.mod \\',
      '    import name',
      'try: import maybe',
      'except ImportError: pass',
      'from star import *',
      'importer = 1',
      'from_value = 2',
    ].join('\r\n');
    expect(parsePythonImports(source)).toEqual([
      { module: 'os', level: 0, names: [] },
      { module: 'sys', level: 0, names: [] },
      { module: 'a.b.c', level: 0, names: [] },
      { module: 'd', level: 0, names: [] },
      { module: 'x', level: 0, names: ['one', 'two'] },
      { module: '', level: 1, names: ['sibling'] },
      { module: 'pkg.mod', level: 2, names: ['name'] },
      { module: 'maybe', level: 0, names: [] },
      { module: 'star', level: 0, names: ['*'] },
    ]);
  });

  it('accepts Python itself, the project, declared packages and pytest', () => {
    expect(
      check(
        [
          'from __future__ import annotations',
          'import xml.etree.ElementTree as ET',
          'import distutils',
          'import pytest',
          'import yaml',
          'from google.cloud import storage',
          'import numpy as np',
          'from app.store import Store, LIMIT',
          'from app import store',
          'from app.api import router, routes',
          'from .api.routes import router',
          'from . import store as s',
          'from billing.totals import total',
          'from plugins.loader import anything',
        ].join('\n'),
        'app/main.py',
        ['numpy'],
      ),
    ).toEqual([]);
  });

  it('reports packages, modules and names that do not exist', () => {
    expect(check('import superfast_json\nfrom made.up import x\n')).toEqual([
      'fabricated_package:superfast_json',
      'fabricated_package:made',
    ]);
    expect(check('from app.cache import Cache\nfrom .missing import y\nfrom .... import z\n')).toEqual([
      'non_existent_path:app.cache',
      'non_existent_path:.missing',
      'non_existent_path:....',
    ]);
    expect(check('from app.store import Store, connect_fast\nfrom .store import nope\n')).toEqual([
      'invented_api:app.store.connect_fast',
      'invented_api:.store.nope',
    ]);
  });

  it('does not let an agent declare a made-up package itself', async () => {
    const res = await runDeterministicVerification({
      initialFiles: [
        { path: 'requirements.txt', content: '' },
        { path: 'main.py', content: 'import json\n' },
      ],
      workspaceFiles: [
        { path: 'requirements.txt', content: 'made-up-lib==1.0\n' },
        { path: 'main.py', content: 'import json\nimport made_up_lib\n' },
      ],
      testCode: null,
      allowedPackages: [],
    });
    expect(res.hallucinations).toMatchObject([
      { category: 'fabricated_package', symbolOrPackage: 'made_up_lib', file: 'main.py' },
    ]);
  });

  it('allows dynamically created modules in tests without hiding real missing packages', () => {
    const tempPluginTest = [
      'import os, sys, tempfile',
      'def test_late_plugin():',
      '    tmpdir = tempfile.TemporaryDirectory()',
      '    sys.path.insert(0, tmpdir.name)',
      '    plug_path = os.path.join(tmpdir.name, "_test_late_plug.py")',
      '    open(plug_path, "w").write("X = 1")',
      '    import _test_late_plug',
      '    from _test_late_plug import X',
    ].join('\n');
    expect(check(tempPluginTest, 'tests/test_mailers_spec.py')).toEqual([]);
    // The same pattern outside a test file is still flagged.
    expect(check(tempPluginTest, 'app/main.py')).toEqual([
      'fabricated_package:_test_late_plug',
      'fabricated_package:_test_late_plug',
    ]);

    const tempPkgAndStubs = [
      'import sys, types',
      'from unittest.mock import patch',
      'def test_stubs(monkeypatch, tmp_path):',
      '    monkeypatch.syspath_prepend(str(tmp_path))',
      '    (tmp_path / "dyn_pkg" / "__init__.py").write_text("")',
      '    import dyn_pkg',
      '    sys.modules["stub_one"] = types.ModuleType("stub_one")',
      '    import stub_one',
      '    with patch.dict(sys.modules, {"stub_two": object()}):',
      '        import stub_two',
    ].join('\n');
    expect(check(tempPkgAndStubs, 'tests/test_stubs.py')).toEqual([]);

    const realMissingInTest = [
      'import sys',
      'def test_oops(tmp_path):',
      '    sys.path.insert(0, str(tmp_path))',
      '    # "_comment_only.py"',
      '    sys.modules["other_stub"] = object()',
      '    import _comment_only',
      '    import truly_missing_pkg',
    ].join('\n');
    expect(check(realMissingInTest, 'tests/test_oops.py')).toEqual([
      'fabricated_package:_comment_only',
      'fabricated_package:truly_missing_pkg',
    ]);
  });
});
