import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export default buildModule("NotareumAccessManagerModule", (m) => {
  const initialAdmin = m.getParameter("initialAdmin");
  const accessManager = m.contract("NotareumAccessManager", [initialAdmin]);
  return { accessManager };
});
