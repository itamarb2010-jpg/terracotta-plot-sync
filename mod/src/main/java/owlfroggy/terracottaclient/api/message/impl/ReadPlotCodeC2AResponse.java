package owlfroggy.terracottaclient.api.message.impl;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import owlfroggy.terracottaclient.api.message.Response;

import java.util.List;

/** data.templates: base64 template code of every line read; data.failed: lines that couldn't be read */
public class ReadPlotCodeC2AResponse extends Response {
    public final List<String> templates;
    public final List<String> failed;

    public ReadPlotCodeC2AResponse(List<String> templates, List<String> failed) {
        super();
        this.templates = templates;
        this.failed = failed;
    }

    @Override
    protected void buildOn(JsonObject out, JsonObject data) {
        super.buildOn(out, data);
        JsonArray t = new JsonArray();
        for (String s : templates) t.add(s);
        data.add("templates", t);
        JsonArray f = new JsonArray();
        for (String s : failed) f.add(s);
        data.add("failed", f);
    }
}
