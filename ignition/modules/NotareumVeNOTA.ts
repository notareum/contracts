import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export default buildModule("VeNOTAModule", (m) => {
  const nota = m.getParameter("nota");
  const accessManager = m.getParameter("accessManager");
  const veNota = m.contract("NotareumVeNOTA", [nota, accessManager]);
  return { veNota };
});
