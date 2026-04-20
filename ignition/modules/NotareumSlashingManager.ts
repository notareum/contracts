import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export default buildModule("SlashingManagerModule", (m) => {
  const nota = m.getParameter("nota");
  const staking = m.getParameter("staking");
  const burnAddress = m.getParameter("burnAddress");
  const accessManager = m.getParameter("accessManager");
  const slashing = m.contract("NotareumSlashingManager", [nota, staking, burnAddress, accessManager]);
  return { slashing };
});
