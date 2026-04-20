import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export default buildModule("NotaRegistryModule", (m) => {
  const nota = m.getParameter("nota");
  const aliasFee = m.getParameter("aliasFee");
  const feeCollector = m.getParameter("feeCollector");
  const accessManager = m.getParameter("accessManager");
  const registry = m.contract("NotareumNotaRegistry", [nota, aliasFee, feeCollector, accessManager]);
  return { registry };
});
