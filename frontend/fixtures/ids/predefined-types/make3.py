"""Predefined types as an applicability filter, on the fixture model.

make.py and make2.py ask for a predefinedType in the requirements; this asks
for it in the applicability, where a miss selects no element at all.
Writes `applicability.ids` and `ifctester-applicability.json` (the names of the
elements ifctester selects) into the folder given:

    python make3.py ../../ifc/predefined-types-ifc4.ifc .
"""
import json, sys, ifcopenshell
from ifctester import ids

model_path, out = sys.argv[1:3]
VALUES = ["STANDARD", "SOLIDWALL", "PARTITIONING", "USERDEFINED", "NOTDEFINED", "X", "Y", "Basic Wall"]
doc = ids.Ids(title="Predefined type as applicability")
for value in VALUES:
    spec = ids.Specification(name=value, ifcVersion=["IFC4"])
    spec.applicability.append(ids.Entity(name="IFCWALL", predefinedType=value))
    spec.requirements.append(ids.Attribute(name="Name"))
    doc.specifications.append(spec)
doc.to_xml(f"{out}/applicability.ids")
doc = ids.open(f"{out}/applicability.ids")
doc.validate(ifcopenshell.open(model_path))
result = {s.name: sorted(e.Name for e in s.applicable_entities) for s in doc.specifications}
with open(f"{out}/ifctester-applicability.json", "w") as f:
    json.dump(result, f, indent=1)
    f.write("\n")
