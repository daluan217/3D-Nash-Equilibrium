"""Audit archived math probe logs; python3 -I scripts/math_probe_audit.py [folder]."""
import json
import re
import sys
from pathlib import Path

MAPS = {'hits', 'hits2', 'bad', 'diffs', 'over'}
COUNTERS = {'wrongShown', 'floatZeroNonzero', 'subCyc', 'notNE', 'noMixed', 'traceDiff',
            'goodRejected', 'falseAdmitted', 'trueRejected', 'falseAccepted', 'fail', 'swallow', 'over1e3'}
# Required positive reach, empty maps, and zero counters for each structured emitter.
JSON_CONTRACTS = {
    'r1-family': ('runs frames cyc', 'hits', ''),
    's10-agree': ('runs', 'hits', ''),
    's10-convreadout': ('runs', 'hits', ''),
    's10-cyclesub': ('cyc', '', 'subCyc'),
    's10-panelsphere': ('frames', 'hits', ''),
    's10-survivors': ('frames pureConv mixedConv', '', 'notNE'),
    's11-brmove': ('runs', 'hits', ''),
    's11-farne': ('runs', 'hits', ''),
    's11-farne2': ('runs', 'hits', ''),
    's11-premature': ('runs', 'hits', ''),
    's12-locked': ('runs disc lockedFrames', 'hits', ''),
    's12-mixbr': ('runs frames p2f subFrames nearRoot', 'hits', ''),
    's12-replay': ('runs frames dropped replays', 'hits', ''),
    's13-conv': ('runs', 'hits', ''),
    's13-flat': ('runs frames named', 'hits', 'noMixed'),
    's13-stratline': ('runs frames', 'hits', ''),
    's13-zrel': ('frames', 'over', ''),
    's15-track': ('frames markers lines', 'hits', ''),
    's5-ratof': ('tries', '', 'wrongShown'),
    's7-camera': ('n fallback', 'hits', ''),
    's7-farzero': ('far snappedNonzero', '', 'floatZeroNonzero'),
    's7-iroot': ('n interior edgeRoot', 'hits', ''),
    's7-tieprose': ('games cont', 'bad', ''),
    's8-briefclaims': ('n joint profiles shelfA', 'bad', ''),
    's8-contdesc': ('n sent area mixFixed phrase', 'bad', ''),
    's8-resolve': ('n cont', 'bad', ''),
    's9-drawn': ('frames', 'hits', ''),
    's9-markers': ('frames pts names', 'hits', ''),
    's9-neparity': ('snaps', 'diffs', 'traceDiff'),
    's9-sphereinbox': ('frames cyc', 'hits hits2', ''),
    's9-tip': ('frames', 'hits', ''),
    's6-steps': ('runs', 'hits', ''),
    's7-ghostaxis': ('runs', '', 'bad'),
    's7-queue': ('trials', 'hits', ''),
    's7-tinyD': ('runs mixedOnly', 'hits', ''),
}
SUMMARY_ROWS = {'s18-cellatk': 6, 's18-cellgate': 1, 's18-edge': 1, 's18-idiom': 1,
                's18-idneg': 1, 's19-mixframe': 1, 's19b-mixgate': 1,
                's19e-mixshapes': 1, 's19f-mixindiff': 1, 's16-hand': 1}
TABLE_ROWS = {'s16-cmp': 16, 's16-neg': 16, 's16-shapes': 19}
NESTED_COUNTERS = {'s15-actions': 'goodRejected falseAdmitted',
                   's15-prob01': 'trueRejected falseAccepted', 's15-valfuzz': 'fail swallow'}
DIAGNOSTIC = {'s13-fx', 's15-pctreach'}
SPECIAL = {'s10-pindist', 's10-purecyc', 's15-claims', 's15-goldmeasure',
           's15-pctgood', 's7-typed', 's12-fixtures', 's18-half'}
SINGLE = {'s7-queue', 's7-ghostaxis', 's7-tinyD', 's7-typed', 's6-steps',
          's12-fixtures', 's13-fx', 's16-hand', 's15-pctreach'}
NAMES = set(JSON_CONTRACTS) | set(SUMMARY_ROWS) | set(TABLE_ROWS) | set(NESTED_COUNTERS) | DIAGNOSTIC | SPECIAL


def objects(text):
    decoder = json.JSONDecoder()
    result, end = [], 0
    for m in re.finditer(r'(?m)^[^\n{]*\{', text):
        start = m.end() - 1
        if start < end:
            continue
        obj, length = decoder.raw_decode(text[start:])
        result.append(obj)
        end = start + length
    return result


def signals(text):
    errors = []
    try:
        stack = objects(text)
    except ValueError:
        return ['malformed JSON object']
    while stack:
        value = stack.pop()
        if isinstance(value, list):
            stack.extend(value)
        elif isinstance(value, dict):
            for key, item in value.items():
                if key in MAPS and key != 'bad' and (not isinstance(item, dict) or item):
                    errors.append(f'{key}={item}')
                if key == 'bad' and not (item == 0 or isinstance(item, dict) and not item):
                    errors.append(f'{key}={item}')
                if key in COUNTERS and (type(item) not in (int, float) or item != 0):
                    errors.append(f'{key}={item}')
                stack.append(item)
    for line in text.splitlines():
        if re.search(r'(?i)\b(?:WRONG|FAIL|HIT|Unhandled|Error:|TRUE[- ]FLAGGED|FALSE[- ]PASSED|CORNER[- ]PASSED)\b', line):
            if not (re.search(r'\bn=\d+\s+wrong=0\b|\b0 wrong\b|"(?:fail|swallow|wrong|bad)":\s*0\b', line)):
                errors.append(line)
        if re.search(r'\bwrong=[1-9]\d*|\b[1-9]\d* wrong(?:\s|$)|\bflagged [1-9]\d*\b|\bex_[\w-]+|^\s+ex\s', line):
            errors.append(line)
    return errors


def audit(name, text):
    assert name in NAMES, f'unknown probe {name}'
    assert text.strip(), 'empty output'
    found = signals(text)
    assert not found, '; '.join(found)
    rows = text.strip().splitlines()
    if name in JSON_CONTRACTS or name in NESTED_COUNTERS:
        obj = json.loads(text)  # Reject trailing diagnostics and truncated/missing summaries.
        if name == 's10-survivors':
            assert set(obj) == {'frames', 'pureConv', 'mixedConv', 'notNE', 'cycle'}, 'unexpected survivor finding counter'
        specs = [JSON_CONTRACTS[name]] if name in JSON_CONTRACTS else [('games', '', NESTED_COUNTERS[name])] * 4
        data = [obj] if name in JSON_CONTRACTS else [obj[k] for k in ('int9', 'near', 'thou', 'wide')]
        for value, (positive, empty, zero) in zip(data, specs):
            for key in positive.split():
                assert type(value[key]) in (int, float) and value[key] > 0, f'no reach {key}'
            for key in empty.split():
                assert isinstance(value[key], dict) and not value[key], f'missing/invalid findings map {key}'
            for key in zero.split():
                assert type(value[key]) in (int, float) and value[key] == 0, f'missing/invalid counter {key}'
    elif name in SUMMARY_ROWS:
        assert len(rows) == SUMMARY_ROWS[name]
        assert all(re.fullmatch(r'.+: [1-9]\d* (?:sentences|citations|shapes), 0 wrong', row) for row in rows)
    elif name in TABLE_ROWS:
        assert len(rows) == TABLE_ROWS[name]
        assert all(re.fullmatch(r'.+\s+n=[1-9]\d* wrong=0', row) for row in rows)
    elif name == 's15-pctgood':
        assert len(rows) == 65
        assert all(re.fullmatch(r'(?:int9|near|wide) n [\w-]+ [1-9]\d*', row) for row in rows)
        assert len({row.rsplit(' ', 1)[0] for row in rows}) == 65
    elif name == 's15-goldmeasure':
        assert len(rows) == 1 and re.fullmatch(r'items [1-9]\d* flagged 0', rows[0])
    elif name == 's15-claims':
        assert len(rows) == 5
        for row, kind in zip(rows, ('int9', 'int2', 'near', 'thou', 'wide')):
            prefix, payload = row.split(' ', 1)
            assert prefix == kind and set(json.loads(payload)) == {'games'} and json.loads(payload)['games'] > 0
    elif name == 's10-purecyc':
        assert text.strip() == '{}\n{}', 'pure cycle branch reached: inspect tip!=exact diagnostic'
    elif name == 's10-pindist':
        counts = [o for o in objects(text) if 'over1e3' in o]
        assert len(counts) >= 4 and all(o['n'] > 0 and o['over1e3'] == 0 for o in counts)
    elif name == 's7-typed':
        assert len(rows) == 35 and all(row.startswith('ok ') for row in rows)
    elif name == 's12-fixtures':
        assert len(rows) == 5
        for row, key in zip(rows, ('s1', 's2', 'r1', 'r2', 'r3')):
            prefix, payload = row.split(' ', 1)
            value = json.loads(payload)
            assert prefix == key and value['conv'] is True and value['isNE'] is True and value['steps'] > 0
    elif name == 's18-half':
        assert len(rows) == 4
        for i, row in enumerate(rows):
            issues, _ = json.JSONDecoder().raw_decode(row)
            assert isinstance(issues, list) and bool(issues) == (i == 1)
    elif name in DIAGNOSTIC:
        # ponytail: observational probes carry no truth oracle; never count them as empty guards.
        assert len(rows) >= 2
    return 'diagnostic-only' if name in DIAGNOSTIC else 'audited'


def self_check():
    assert len(NAMES) == 61
    clean = '{\n "frames": 2,\n "hits": {}\n}'
    assert audit('s9-drawn', clean) == 'audited'
    for bad in ('{"frames":2}', '{"frames":0,"hits":{}}', '{"frames":2,"hits":null}',
                '{"frames":2,"hits":[1]}', '{"frames":2,"hits":{"outside":1}}',
                '{broken}', clean+'\nError: crashed'):
        try:
            audit('s9-drawn', bad)
        except (AssertionError, ValueError, KeyError, TypeError):
            pass
        else:
            raise AssertionError('audit admitted '+bad)
    for bad in ('{"hits":null}', '{"hits":[1]}', '{"hits2":{"outside":1}}', '{"nested":[{"falseAccepted":1}]}',
                'case n=4 wrong=1', 'cell: 4 sentences, 1 wrong', 'HIT invalid input'):
        assert signals(bad)
    assert not signals('FALSE plain n=4 wrong=0\nitems 4 flagged 0')
    survivor = {'frames': 2, 'pureConv': 1, 'mixedConv': 1, 'notNE': 0, 'cycle': 1}
    assert audit('s10-survivors', json.dumps(survivor)) == 'audited'
    for key in ('M2 pure ━━: exact prints differently', 'M3 mixed ━━: computeMixedNE/cx prints differently',
                'M6 NOT-NE within 1e-3: snap prints differently', 'M8 cycle now: cx prints differently'):
        try:
            audit('s10-survivors', json.dumps({**survivor, key: 1}))
        except AssertionError:
            pass
        else:
            raise AssertionError('audit admitted survivor finding '+key)
    print('math probe audit self-check: malformed, missing, zero-reach, nested and failure controls rejected')


if __name__ == '__main__':
    self_check()
    if len(sys.argv) > 1:
        folder = Path(sys.argv[1])
        lines = folder.joinpath('index.log').read_text().splitlines()
        assert lines.count('DONE') == 1
        rows = [re.fullmatch(r'm22-(\S+) (\d+) exit (\d+)', s) for s in lines if s and s != 'DONE']
        assert len(rows) == 113 and all(rows), 'incomplete or malformed index'
        assert len({(m[1], m[2]) for m in rows}) == 113, 'duplicate run'
        assert {m[1] for m in rows} == NAMES, 'probe inventory mismatch'
        seeds = {m[2] for m in rows if m[1] not in SINGLE}
        assert len(seeds) == 2 and '0' not in seeds, 'expected two fresh sweep seeds'
        assert {(m[1], m[2]) for m in rows} == {(name, seed) for name in NAMES for seed in ({'0'} if name in SINGLE else seeds)}, 'probe seed coverage mismatch'
        failures, diagnostics = [], []
        for m in rows:
            try:
                assert m[3] == '0', f'exit {m[3]}'
                status = audit(m[1], (folder / f's-m22-{m[1]}-{m[2]}.log').read_text())
                if status == 'diagnostic-only':
                    diagnostics.append(f'{m[1]}:{m[2]}')
            except (AssertionError, ValueError, KeyError, TypeError, OSError) as exc:
                failures.append({'probe': m[1], 'seed': m[2], 'signal': str(exc) or 'output contract failed'})
        print(json.dumps({'runs': len(rows), 'untriaged': failures, 'diagnostic_only': diagnostics}, indent=2))
        sys.exit(bool(failures))
