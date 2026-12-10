import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

// The gate is bound to one registry, so it is deployed after it. The registry mints
// nothing until `setConformanceGate(gate)` has been called on it: by the admin before
// permissions are configured (see scripts/deploy-all.ts), or by ROLE_PROTOCOL_ADMIN after.
export default buildModule("ConformanceGateModule", (m) => {
  const registry = m.getParameter("registry");
  const gate = m.contract("NotareumConformanceGate", [registry]);
  return { gate };
});
