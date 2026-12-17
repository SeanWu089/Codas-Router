import assert from "node:assert/strict";
import test from "node:test";
import { addRouterTools, deviceSnapshot, dceDeviceSnapshot, dceAcceptanceTools } from "../src/mcp-device-tools.js";
import { DeviceRegistry } from "../src/device-registry.js";

test("tools/list adds read-only device discovery and safe device selector to open_workspace", () => {
  const message = { jsonrpc: "2.0", id: 1, result: {
    tools: [{ name: "open_workspace", description: "Open a directory", inputSchema: {
      type: "object", required: ["path"], properties: { path: { type: "string" } }
    } }, { name: "read", inputSchema: { type: "object" } }]
  } };
  const augmented = addRouterTools(message);
  assert.equal(message.result.tools.length, 2, "do not mutate backend tool list");
  assert.equal(augmented.result.tools.length, 3);
  assert.equal(augmented.result.tools[0].inputSchema.properties.device_id.type, "string");
  assert.deepEqual(augmented.result.tools[0].inputSchema.required, ["path"]);
  assert.equal(augmented.result.tools[2].name, "codas_list_devices");
  assert.equal(augmented.result.tools[2].annotations.readOnlyHint, true);
  assert.equal(addRouterTools(augmented).result.tools.length, 3);
  assert.deepEqual(dceAcceptanceTools().map(t=>t.name),['codas_dce_status','codas_list_devices','open_workspace','read']);
  assert.ok(dceAcceptanceTools().every(t=>t.annotations.readOnlyHint));
  assert.ok(!augmented.result.tools.some(t=>t.name==='codas_dce_status'));
});

test("device discovery distinguishes local reachability, unknown agent backend and offline peers", () => {
  const devices = new DeviceRegistry();
  devices.register({ id: "local", platform: "darwin", presence: "static", roots: ["/Users/fixture-user"] });
  devices.register({ id: "wins", platform: "win32", presence: "static", roots: [] });
  devices.register({ id: "peer", platform: "win32", presence: "static", enabled: false });
  const entries = [
    { id: "local", name: "Mac", platform: "darwin", kind: "router" },
    { id: "wins", name: "Windows", platform: "win32", kind: "agent" },
    { id: "peer", name: "PC Router", platform: "win32", kind: "router" }
  ];
  const runtime = {
    localDeviceId: "local", devices,
    catalog: { list: () => entries },
    peerMesh: { peers: new Map([["peer", {}]]), peerHealth: new Map() }
  };
  const result = deviceSnapshot(runtime, true);
  assert.equal(result.devices.length, 3);
  assert.equal(result.devices[0].name, "Mac");
  assert.equal(result.devices[0].backendReachable, true);
  const agent = result.devices.find((device) => device.id === "wins");
  const peer = result.devices.find((device) => device.id === "peer");
  assert.equal(agent.backendReachable, null);
  assert.equal(agent.executionVerified, null);
  assert.equal(peer.status, "offline");
  assert.ok(!JSON.stringify(result).includes("token"));
});

test('DCE discovery includes Android and offline members without registering execution routes',()=>{
  const devices=new DeviceRegistry();
  devices.register({id:'mac',platform:'darwin',presence:'static',roots:['/Fixture']});
  const runtime={localDeviceId:'mac',devices,catalog:{list:()=>[{id:'mac',name:'Mac',platform:'darwin',kind:'router'}]}};
  const view={version:1,localId:'mac',coreId:'mac',epoch:5,pending:false,devices:[
    {id:'mac',name:'Mac',platform:'darwin',presence:'online',eligible:true},
    {id:'phone',name:'Phone',platform:'android',presence:'online',eligible:true},
    {id:'pc',name:'PC',platform:'win32',presence:'offline',eligible:true},
    {id:'observer',name:'Observer',platform:'android',presence:'unknown',eligible:false}
  ]};
  const result=dceDeviceSnapshot(runtime,true,view);
  assert.equal(result.networkViewAvailable,true);assert.equal(result.devices.length,4);
  const phone=result.devices.find(d=>d.id==='phone');
  assert.equal(phone.status,'online');assert.equal(phone.coreEligible,true);assert.equal(phone.isCore,false);
  assert.equal(phone.executionRouteRegistered,false);assert.equal(phone.backendReachable,null);assert.deepEqual(phone.authorizedRoots,[]);
  assert.equal(result.devices.find(d=>d.id==='pc').status,'offline');
  assert.equal(result.devices.find(d=>d.id==='observer').coreEligible,false);
  assert.equal(devices.list().length,1);assert.equal(devices.get('phone'),null);
  assert.equal(dceDeviceSnapshot(runtime,true,null).networkViewAvailable,false);
  assert.equal(dceDeviceSnapshot(runtime,true,{...view,localId:'other'}).devices.length,1);
  runtime.privateState={isAgentRevoked:id=>id==='phone'};
  assert.ok(!dceDeviceSnapshot(runtime,true,view).devices.some(d=>d.id==='phone'));
});
