import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export default buildModule("ValidatorStakingModule", (m) => {
  const nota = m.getParameter("nota");
  const accessManager = m.getParameter("accessManager");
  const staking = m.contract("NotareumValidatorStaking", [nota, accessManager]);
  return { staking };
});
