import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export default buildModule("NOTATokenModule", (m) => {
  const accessManager = m.getParameter("accessManager");
  const nota = m.contract("NotareumNOTAToken", [accessManager]);
  return { nota };
});
