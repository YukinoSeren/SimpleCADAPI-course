"""Build the initial constraint in a fresh native-only sandbox, before planning."""
def main(req):
    from simplecadapi.editor.ai_edit.native_worker import admitted
    from simplecadapi.editor.ai_edit import acceptance
    from simplecadapi.editor.ai_edit.contract import digest
    try:
        stock = admitted(req["packet"])
        if req.get("op") == "freeze-batch":
            from simplecadapi.editor.ai_edit.batch_native import freeze
            binding = stock.bind(req["bindingId"], req["identity"])
            contracts = freeze(binding, req["edits"], req["version"])
            return {"input": digest(req), "contracts": [c.describe() for c in contracts]}
        picked = req["pick"]
        binding = stock.bind(picked["bindingId"], req["identity"])
        from simplecadapi.editor.ai_edit.plate import freeze
        contract = freeze(binding, picked, req["diameter"], model_version=req["version"],
                          depth_mm=req.get("depthMm"), thickness_mm=req.get("thicknessMm"),
                          offset_mm=req.get("offsetMm"), new_bore=req.get("newBore"),
                          slot_width=req.get("slotWidthMm"), rib_width=req.get("ribWidthMm"),
                          fillet=req.get("fillet"))
        return {"input": digest(req), "contract": contract.describe()}
    except ValueError as exc:
        return {"failure": str(exc)[:200]}
