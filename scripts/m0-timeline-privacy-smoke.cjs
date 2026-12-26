'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const local = require('./m0-local-api.cjs');
const {authenticate} = require('./m0-snauth-smoke.cjs');
const {permissions, READ_PERMISSIONS} = require('./m0-acl.cjs');

const CONTAINER = '/Root/Content/timelines/Timelines';
const VISITOR = '/Root/IMS/BuiltIn/Portal/Visitor';
const NO_READ = {...READ_PERMISSIONS, See:'deny', Open:'deny', OpenMinor:'deny', SeePermissions:'deny'};

function isDenied(response) {
  return [401,403,404].includes(response.status)
    || (response.status === 500 && response.value?.error?.code === 'NotEnoughPermissions')
    || (response.status === 400 && response.value?.error?.code === 'RequestError'
      && response.value?.error?.exceptiontype === 'SenseNetSecurityException');
}

async function smoke() {
  const file = path.join(local.ROOT, 'timeline-privacy-smoke.json');
  const checks = [];
  const report = {
    version:2, ranAt:new Date().toISOString(), repository:local.REPOSITORY, passed:false,
    authentication:'Visitor and local SNAuth reader/editor. Only admin changes ACLs.',
    scope:'Explicit local ACL transitions. Visibility fields and ACL updates are separate operations.',
    checks
  };
  const save = () => fs.writeFileSync(file, JSON.stringify(report,null,2));
  save();

  const accounts = local.readAccounts();
  const admin = accounts.admin;
  const editor = {token:(await authenticate('editor')).token};
  const reader = {token:(await authenticate('reader')).token};
  const readers = [
    {role:'Visitor', identity:VISITOR},
    {role:'SNAuth reader', identity:accounts.reader.path, account:reader}
  ];
  const name = 'm0-privacy-' + crypto.randomUUID();
  const pendingNames = new Set();
  let createdId;
  const sourceIds = local.protectedIds();
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ6kAAAAASUVORK5CYII=', 'base64');
  const passed = (label, detail={}) => checks.push({name:label,...detail,passed:true});
  function expectDenied(response, label) {
    assert.ok(isDenied(response), label + ': HTTP ' + response.status);
    passed(label,{status:response.status});
  }
  function get(id, account, select='Id,Name,Path') {
    return local.request(local.endpoint(id) + '?' + new URLSearchParams({$select:select}), {account});
  }
  try {
    for (const {role, account} of readers) {
      const container = await get(CONTAINER, account);
      assert.equal(container.status, 200);
      assert.equal(container.value.d.Path, CONTAINER);
      const unauthorized = name + '-unauthorized-' + (account ? 'reader' : 'visitor');
      pendingNames.add(unauthorized);
      const post = await local.request(local.endpoint(CONTAINER), {
        method:'POST', account, body:{__ContentType:'Timeline', Name:unauthorized, IsVisible:true}
      });
      expectDenied(post, role + ' can read the container but cannot create a Timeline');
      assert.equal((await get(CONTAINER + '/' + unauthorized, admin)).status, 404);
    }
    pendingNames.add(name);
    const timeline = await local.api(CONTAINER, {
      method:'POST', account:editor, query:{metadata:'no'}, body:{__ContentType:'Timeline', Name:name}
    });
    createdId = timeline.Id;
    assert.ok(Number.isInteger(createdId) && !sourceIds.has(createdId));
    assert.equal(timeline.Path, CONTAINER + '/' + name);
    assert.equal(timeline.IsVisible, false);
    assert.equal(await local.api(timeline.Id, {operation:'HasPermission', query:{permissions:'SetPermissions'}, account:editor}), false);
    passed('SNAuth editor creates a default private Timeline without SetPermissions');

    const entry = await local.api(timeline.Id, {
      method:'POST', account:editor, query:{metadata:'no'}, body:{__ContentType:'TimelineEntry', Name:'private-entry', Position:1}
    });
    await local.upload(CONTAINER, {
      name, contentType:'Timeline', contentId:timeline.Id, field:'CoverImageBin', bytes:image, mime:'image/png', account:editor
    });
    const binaryUrl = local.REPOSITORY + '/binaryhandler.ashx?nodeid=' + timeline.Id + '&propertyname=CoverImageBin';
    const setRead = allow => permissions(timeline.Id, readers.map(({identity}) => ({identity,...(allow ? READ_PERMISSIONS : NO_READ)})));
    const patch = body => local.api(timeline.Id, {method:'PATCH', account:editor, body});
    async function checkAccess(stage, readable) {
      for (const {role, account} of readers) {
        const label = stage + ' / ' + role;
        const content = await get(timeline.Id, account, 'Id,Path,IsVisible,Hidden,Description,CoverImageBin');
        const child = await get(entry.Id, account);
        const binary = await local.request(binaryUrl, {account});
        if (!readable) {
          expectDenied(content, label + ' Timeline denied');
          expectDenied(child, label + ' entry denied');
          expectDenied(binary, label + ' cover denied');
          continue;
        }
        assert.equal(content.status, 200, label);
        assert.equal(content.value.d.Id, timeline.Id);
        assert.equal(content.value.d.IsVisible, true);
        assert.equal(content.value.d.Hidden, false);
        assert.equal(child.status, 200, label);
        assert.equal(child.value.d.Id, entry.Id);
        assert.equal(binary.status, 200, label);
        assert.deepEqual(binary.bytes, image);
        passed(label + ' reads the published Timeline, entry and exact cover bytes');
      }
    }
    async function publish() {
      const actual = await local.api(timeline.Id, {account:admin, query:{$select:'IsVisible,Hidden', metadata:'no'}});
      assert.equal(actual.IsVisible, true);
      assert.equal(actual.Hidden, false);
      await setRead(true);
      await checkAccess('Explicit grant', true);
    }
    await checkAccess('New child without a grant', false);
    await patch({IsVisible:true});
    await checkAccess('Visibility field alone', false);
    await publish();
    const acl = () => local.api(timeline.Id, {operation:'GetAcl', account:admin});
    const before = await acl();
    await patch({DisplayName:'Renamed test timeline'});
    assert.deepEqual(await acl(), before, 'Title-only update changed the Timeline ACL.');
    passed('Title-only PATCH leaves the explicit read grants unchanged');
    for (const {role, account} of readers) {
      const response = await local.request(local.endpoint(timeline.Id), {method:'PATCH', account, body:{IsVisible:false}});
      expectDenied(response, role + ' visibility PATCH denied');
    }
    await checkAccess('After unauthorized edits', true);

    // Revoke first, so even a failed subsequent field update leaves the fixture closed.
    await setRead(false);
    await checkAccess('Revocation before hide', false);
    await patch({IsVisible:false});
    assert.equal((await get(timeline.Id, editor, 'IsVisible')).value.d.IsVisible, false);
    await checkAccess('Private after hide', false);
    await patch({IsVisible:true, Hidden:true});
    assert.equal((await get(timeline.Id, editor, 'Hidden')).value.d.Hidden, true);
    await checkAccess('Hidden with read still revoked', false);
    await patch({Hidden:false});
    await checkAccess('Unhide before grant', false);
    await publish();
  } catch (error) {
    report.error = error.message;
    save();
    throw error;
  } finally {
    try {
      report.cleaned = 0;
      for (const pending of pendingNames) {
        const result = await get(CONTAINER + '/' + pending, admin);
        if (result.status === 404 && (pending !== name || !createdId)) continue;
        assert.equal(result.status, 200, 'Could not verify UUID fixture ownership.');
        const actual = result.value.d;
        if (pending === name && createdId) assert.equal(actual.Id, createdId);
        assert.ok(Number.isInteger(actual.Id) && !sourceIds.has(actual.Id)
          && actual.Name === pending && actual.Path === CONTAINER + '/' + pending, 'UUID cleanup ownership failed.');
        await local.api(actual.Id, {method:'DELETE', account:admin, query:{permanent:'true'}});
        assert.equal((await get(actual.Id, admin)).status, 404);
        report.cleaned++;
      }
    } catch (error) {
      report.cleanupError = 'UUID cleanup ownership or deletion failed.';
      save();
      throw error;
    }
  }
  report.passed = true;
  save();
  console.log(JSON.stringify({passed:true, checks:checks.length, cleaned:report.cleaned}));
  return report;
}
module.exports = {smoke};
if (require.main === module) smoke().catch(error => {console.error(error.message); process.exitCode = 1;});
