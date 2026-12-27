/* LiveCockpit (native/cockpit_mask_test.cpp, put into compositor_test.cpp by fullview-patch.js): the FullView map as
 * the car has it, a 1632x540 video of target map hosted by another client's layer on the panel, takes the host's mask
 * in every way a video can be drawn. packed: always_packed (the car's setting; one packed quad, no atlas);
 * mask_first: the host asks before the video exists. */
static void cockpit_mask(bool packed, bool mask_first)
{
    const uint32_t vw = 1632, vh = 540;
    const Rect at = R(144, 76, vw, vh);
    Rig r;
    std::string err;
    const auto say = [&](const char *what, bool cond) {
        char name[200];
        std::snprintf(name, sizeof name, "LiveCockpit mask (%s, %s): %s", packed ? "always packed" : "atlas",
                      mask_first ? "asked before the video" : "asked while shown", what);
        ok(name, cond);
    };
    const uint32_t img = r.comp->add_image(2, r.panel, params(Klass::Content, at), 8, 8, 30, Sampling::Nearest, r.now, &err);
    std::vector<uint8_t> px(8 * 8 * 4, 200);
    static_cast<ImageLayer *>(r.comp->layer(2, img))->update({}, px.data(), px.size(), &err);
    Host h;
    h.rect = at;
    h.src = R(0, 0, W, H);
    h.edge.mask_mode = 1;
    h.edge.mask_feather = 252;
    h.edge.cut[0] = 300;
    h.edge.cut[1] = 200;
    h.edge.cut[2] = 80;
    h.edge.cut[3] = 60;
    if (mask_first)
        say("the host is taken", r.comp->host_layers(2, r.panel, r.map, h, &err));
    r.run(100);
    r.slots.on_shown(0x01000400, r.now);
    r.run(100);
    VideoParams vp;
    vp.w = vw;
    vp.h = vh;
    vp.always_packed = packed;
    LayerParams lp = params(Klass::Content, at);
    lp.hosted = "map";
    const uint32_t id = r.comp->add_video(1, r.panel, lp, vp, r.now, &err);
    VideoLayer *vl = static_cast<VideoLayer *>(r.comp->layer(1, id));
    std::vector<uint8_t> f((size_t)vw * (vh + vh / 2), 128);
    const auto play = [&](int n) {
        for (int k = 0; k < n; k++) {
            for (size_t i = 0; i < (size_t)vw * vh; i++)
                f[i] = (uint8_t)((i / 97 + (size_t)k * 5) & 0xff);
            vl->offer(f.data(), r.now);
            r.run(40);
        }
    };
    /* the video's visible quads: how many, and how many of them with the mask as asked for now */
    const auto quads = [&](int *seen, int *masked) {
        *seen = *masked = 0;
        FakeGraph *g = r.g("panel");
        if (!g)
            return;
        for (const auto &kv : g->shown.quads) {
            const FakeQuad &q = kv.second;
            if (!q.visible || !q.uniforms.count("u_size") || q.uniforms.at("u_size")[0] != (float)vw)
                continue;
            ++*seen;
            const std::vector<float> want = {(float)h.edge.mask_mode, (float)h.edge.mask_feather, 144.f, 76.f};
            const std::vector<float> size = {(float)vw, (float)vh}, cut = {300.f, 200.f, 380.f, 260.f};
            *masked += r.gpu.effects.count(q.effect) && r.gpu.effects.at(q.effect).find("u_mask") != std::string::npos &&
                       q.uniforms.count("u_mask") && q.uniforms.at("u_mask") == want && q.uniforms.count("u_mask_sz") &&
                       q.uniforms.at("u_mask_sz") == size && q.uniforms.count("u_cut0") && q.uniforms.at("u_cut0") == cut &&
                       q.uniforms.count("u_opacity") && q.uniforms.at("u_opacity")[0] > 0 &&
                       g->shown.buffers.count(q.textures.at("u_image"));
        }
    };
    int seen = 0, masked = 0;
    play(5);
    if (!mask_first) {
        quads(&seen, &masked);
        say("without a host's mask the picture is drawn plain", seen == 1 && masked == 0);
        say("the host is taken", r.comp->host_layers(2, r.panel, r.map, h, &err));
        r.run(50);
    }
    quads(&seen, &masked);
    say("the picture on the panel is drawn with the mask and the cut-out", seen == 1 && masked == 1);
    play(5);
    quads(&seen, &masked);
    say("and with every frame after", seen == 1 && masked == 1);
    h.edge.mask_feather = 296;
    r.comp->host_layers(2, r.panel, r.map, h, &err);
    r.run(50);
    quads(&seen, &masked);
    say("another width of the fade reaches it", seen == 1 && masked == 1);
    const uint32_t mode = h.edge.mask_mode;
    h.edge.mask_mode = 0;
    r.comp->host_layers(2, r.panel, r.map, h, &err);
    r.run(50);
    quads(&seen, &masked);
    say("the mask off again: plain, still shown", seen == 1 && masked == 0);
    h.edge.mask_mode = mode;
    r.comp->host_layers(2, r.panel, r.map, h, &err);
    r.run(50);
    quads(&seen, &masked);
    say("and on again", seen == 1 && masked == 1);
    /* waze-on-cluster makes its layer again (another size, a reconnect): the new one is masked too */
    r.comp->remove(1, id);
    r.run(50);
    const uint32_t again = r.comp->add_video(1, r.panel, lp, vp, r.now, &err);
    vl = static_cast<VideoLayer *>(r.comp->layer(1, again));
    play(5);
    quads(&seen, &masked);
    say("a new video in the same host is masked", seen == 1 && masked == 1);
    /* motion past the budget, the exact picture after it: whichever quad shows is masked */
    bool all = true;
    for (int k = 0; k < 40; k++) {
        play(1);
        quads(&seen, &masked);
        all = all && seen == 1 && masked == 1;
    }
    r.run(1500);
    quads(&seen, &masked);
    say("in motion and at rest, whichever quad shows", all && seen == 1 && masked == 1);
}

/* LiveCockpit's cockpit-center: the CarPlay centre screen (1088x360, drawn 1.5 times as large) hosted in the place of
 * the phone's own cluster map. It is in front whichever of the two was made last, takes the host's mask, and while its
 * picture shows the phone's map is suspended; that one is back, with its last picture, as soon as ours goes. */
static void cockpit_front()
{
    const uint32_t vw = 1632, vh = 540, fw = 1088, fh = 360;
    const Rect at = R(144, 76, vw, vh);
    Rig r;
    std::string err, why;
    const auto say = [&](const char *what, bool cond) {
        char name[200];
        std::snprintf(name, sizeof name, "LiveCockpit centre picture: %s", what);
        ok(name, cond);
    };
    const uint32_t img = r.comp->add_image(2, r.panel, params(Klass::Content, at), 8, 8, 30, Sampling::Nearest, r.now, &err);
    std::vector<uint8_t> px(8 * 8 * 4, 200);
    static_cast<ImageLayer *>(r.comp->layer(2, img))->update({}, px.data(), px.size(), &err);
    /* a layer of the host's outside the picture, below everything: it is never suspended with the map */
    const uint32_t low = r.comp->add_image(2, r.panel, params(Klass::Ambient, R(0, 640, 64, 64)), 8, 8, 30,
                                           Sampling::Nearest, r.now, &err);
    static_cast<ImageLayer *>(r.comp->layer(2, low))->update({}, px.data(), px.size(), &err);
    Host h;
    h.rect = at;
    h.src = R(0, 0, W, H);
    h.edge.mask_mode = 1;
    h.edge.mask_feather = 252;
    say("the host is taken", r.comp->host_layers(2, r.panel, r.map, h, &err));
    r.run(100);
    r.slots.on_shown(0x01000400, r.now);
    r.run(100);
    const auto make = [&](uint64_t owner, uint32_t w, uint32_t hh, int z) {
        VideoParams vp;
        vp.w = w;
        vp.h = hh;
        vp.always_packed = true;
        LayerParams lp = params(Klass::Content, at);
        lp.hosted = "map";
        lp.z = z;
        return r.comp->add_video(owner, r.panel, lp, vp, r.now, &err);
    };
    int step = 0;
    const auto play = [&](uint64_t owner, uint32_t id, uint32_t w, uint32_t hh, int n) {
        std::vector<uint8_t> f((size_t)w * (hh + hh / 2), 128);
        for (int k = 0; k < n; k++, step++) {
            for (size_t i = 0; i < (size_t)w * hh; i++)
                f[i] = (uint8_t)((i / 97 + (size_t)step * 5) & 0xff);
            static_cast<VideoLayer *>(r.comp->layer(owner, id))->offer(f.data(), r.now);
            r.run(40);
        }
    };
    /* visible quads of a video w pixels wide; all of them masked over the whole window? */
    const auto quads = [&](uint32_t w, bool *masked) {
        int n = 0;
        *masked = true;
        FakeGraph *g = r.g("panel");
        if (!g)
            return 0;
        for (const auto &kv : g->shown.quads) {
            const FakeQuad &q = kv.second;
            if (!q.visible || !q.uniforms.count("u_size") || q.uniforms.at("u_size")[0] != (float)w)
                continue;
            n++;
            const std::vector<float> want = {1.f, 252.f, 144.f, 76.f}, size = {(float)vw, (float)vh};
            *masked = *masked && q.uniforms.count("u_mask") && q.uniforms.at("u_mask") == want &&
                      q.uniforms.count("u_mask_sz") && q.uniforms.at("u_mask_sz") == size;
        }
        return n;
    };
    bool m = false;
    uint32_t phone = make(1, vw, vh, 0);
    play(1, phone, vw, vh, 5);
    say("the phone's map shows", quads(vw, &m) == 1 && m);
    const uint32_t centre = make(3, fw, fh, 1);
    say("its layer is taken beside the phone's map", centre != 0);
    r.run(100);
    say("without a picture of its own the phone's map stays",
        quads(vw, &m) == 1 && r.comp->state(phone, &why) == LayerState::Shown);
    play(3, centre, fw, fh, 5);
    say("its picture shows, masked over the whole window", quads(fw, &m) == 1 && m);
    say("the phone's map is suspended, not drawn",
        quads(vw, &m) == 0 && r.comp->state(phone, &why) == LayerState::Suspended);
    say("the host's own layers all stay", r.comp->state(img, &why) == LayerState::Shown &&
                                              r.comp->state(low, &why) == LayerState::Shown);
    /* waze-on-cluster makes its layer again: the newer one is no reason to cover ours */
    r.comp->remove(1, phone);
    r.run(50);
    phone = make(1, vw, vh, 0);
    play(1, phone, vw, vh, 5);
    say("the phone's map made again stays behind", quads(fw, &m) == 1 && m && quads(vw, &m) == 0);
    r.comp->layer(3, centre)->params.visible = false;
    r.comp->changed(r.comp->layer(3, centre));
    r.run(60);
    say("ours hidden: the phone's map is back, without a new picture from the phone",
        quads(vw, &m) == 1 && m && quads(fw, &m) == 0 && r.comp->state(phone, &why) == LayerState::Shown);
    r.comp->layer(3, centre)->params.visible = true;
    r.comp->changed(r.comp->layer(3, centre));
    play(3, centre, fw, fh, 3);
    say("ours again", quads(fw, &m) == 1 && quads(vw, &m) == 0);
    r.comp->remove_owner(3);
    r.run(60);
    say("our program gone: the phone's map is back", quads(vw, &m) == 1 && m);
}

