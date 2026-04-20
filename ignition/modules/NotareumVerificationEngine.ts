import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export default buildModule("VerificationEngineModule", (m) => {
  const nota = m.getParameter("nota");
  const registry = m.getParameter("registry");
  const staking = m.getParameter("staking");
  const feeManager = m.getParameter("feeManager");
  const accessManager = m.getParameter("accessManager");
  const engine = m.contract("NotareumVerificationEngine", [nota, registry, staking, feeManager, accessManager]);
  return { engine };
});
