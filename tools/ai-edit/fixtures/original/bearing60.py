# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi", "marimo"]
#
# [tool.simplecadapi]
# kind = "assembly"
# id = "bearing60"
# revision = "1.0.0"
# ///
import marimo
app = marimo.App()

with app.setup:
    import simplecadapi as scad


@app.cell
def _():
    housing = scad.use("housing.py")
    lid = scad.use("lid.py")
    return housing, lid


@app.cell
def _(housing, lid):
    _base = scad.make_assembly_rassembly(assembly_id="bearing60", name="B60 轴承安装座")
    _fixed = scad.add_component_rassembly(_base, housing, "housing",
              scad.identity_placement_rplacement(), name="B60 座体")
    bearing60 = scad.add_component_rassembly(_fixed, lid, "lid",
              scad.make_placement_rplacement((0,0,40)), name="B60 压盖")
    return (bearing60,)


if __name__ == "__main__":
    app.run()
