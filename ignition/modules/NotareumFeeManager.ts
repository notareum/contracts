import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export default buildModule("FeeManagerModule", (m) => {
  const nota = m.getParameter("nota");
  const burnAddress = m.getParameter("burnAddress");
  const treasury = m.getParameter("treasury");
  const accessManager = m.getParameter("accessManager");
  const feeManager = m.contract("NotareumFeeManager", [nota, burnAddress, treasury, accessManager]);
  return { feeManager };
});
