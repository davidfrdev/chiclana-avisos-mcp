import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { createMcpServer } from "../dist/server.js";
import { GecorClient, GecorApiError } from "../dist/client.js";

const FIXTURE_IMAGE = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");

const COMMENT = {
  Error: null,
  AvisoComentarioID: 193990,
  AvisoID: 2420595,
  UsuarioID: 12149,
  NomUsuario: "dafr",
  FechaComentario: "2026-12-21T23:01:51.75",
  Comentario: "Sigue llena",
  Publico: true,
  CiudadanoID: 330055,
  NombreCiudadano: "David ",
  UrlImage: "",
  UrlFotoComentario: "https://blob.example/comment.png",
};

function responseText(result) {
  return result.content.map((item) => item.text ?? "").join("\n");
}

class TestTransport {
  onmessage;
  onerror;
  onclose;
  peer;
  async start() {}
  async send(message) { queueMicrotask(() => this.peer.onmessage?.(message)); }
  async close() { this.onclose?.(); }
}

function linkedTransports() {
  const left = new TestTransport();
  const right = new TestTransport();
  left.peer = right;
  right.peer = left;
  return [left, right];
}

async function withServer(run, overrides = {}) {
  const calls = { list: [], upload: [], submit: [], other: [] };
  const fakeClient = {
    ayuntamientoID: 268,
    async getComentariosAviso(avisoID) {
      calls.list.push(avisoID);
      return overrides.comments ?? [{ ...COMMENT }];
    },
    async guardarFotoBase64(dataUri) {
      calls.upload.push(dataUri);
      if (overrides.uploadError) throw overrides.uploadError;
      return "fixture-photo-url";
    },
    async nuevoComentarioAviso(input) {
      calls.submit.push(input);
      if (overrides.failWith) throw overrides.failWith;
      return {
        Error: null,
        AvisoComentarioID: 77,
        AvisoID: input.avisoID,
        Comentario: input.message,
        Publico: input.publico,
        UrlFotoComentario: input.fotoComentario ?? "",
      };
    },
    async getPetitionerIdentity() { calls.other.push("getPetitionerIdentity"); throw new Error("unexpected"); },
    async getAyuntamiento() { calls.other.push("getAyuntamiento"); throw new Error("unexpected"); },
    async nuevaIncidencia() { calls.other.push("nuevaIncidencia"); throw new Error("unexpected"); },
  };
  const server = createMcpServer(fakeClient);
  const client = new Client({ name: "test-client", version: "1.0" });
  const [clientTransport, serverTransport] = linkedTransports();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await run(client, calls);
  } finally {
    await client.close();
    await server.close();
  }
}

test("getComentariosAviso posts token and avisoID to the official comments endpoint", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify([COMMENT]), { status: 200 });
  };
  try {
    const client = new GecorClient({ baseUrl: "https://example.invalid" });
    client.ensureAuthenticated = async () => "fixture-token";
    const comments = await client.getComentariosAviso(2420595);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://example.invalid/Incident/getComentariosAviso");
    assert.equal(calls[0].options.method, "POST");
    assert.deepEqual(JSON.parse(calls[0].options.body), { token: "fixture-token", avisoID: 2420595 });
    assert.equal(comments.length, 1);
    assert.equal(comments[0].UrlFotoComentario, "https://blob.example/comment.png");

    globalThis.fetch = async () => new Response(JSON.stringify([{ Error: "Invalid token", AvisoComentarioID: 0 }]), { status: 200 });
    await assert.rejects(client.getComentariosAviso(2420595), /Invalid token/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("nuevoComentarioAviso posts token, avisoID, message and publico, and never retries a write", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    return new Response(JSON.stringify([{ Error: null, AvisoComentarioID: 11, Comentario: "hola", Publico: true, UrlFotoComentario: "https://blob.example/comment.png" }]), { status: 200 });
  };
  try {
    const client = new GecorClient({ baseUrl: "https://example.invalid" });
    client.ensureAuthenticated = async () => "fixture-token";
    const created = await client.nuevoComentarioAviso({ avisoID: 2420595, message: "hola", publico: true });
    assert.equal(calls[0].url, "https://example.invalid/Incident/newComentarioAviso");
    assert.equal(calls[0].options.method, "POST");
    assert.equal(calls[0].body.token, "fixture-token");
    assert.equal(calls[0].body.avisoID, 2420595);
    assert.equal(calls[0].body.message, "hola");
    assert.equal(calls[0].body.publico, true);

    assert.equal(created.AvisoComentarioID, 11);

    calls.length = 0;
    await client.nuevoComentarioAviso({ avisoID: 2420595, message: "solo texto" });
    assert.equal(calls[0].body.fotoComentario, undefined);
    assert.deepEqual(calls[0].body, { token: "fixture-token", avisoID: 2420595, message: "solo texto", publico: true });
    assert.equal(calls[0].body.publico, true);

    calls.length = 0;
    globalThis.fetch = async (url, options) => {
      calls.push({ url, options });
      return new Response("gateway error", { status: 502 });
    };
    await assert.rejects(client.nuevoComentarioAviso({ avisoID: 2420595, message: "hola" }), (err) => {
      assert.ok(err instanceof GecorApiError);
      assert.equal(err.status, 502);
      return true;
    });
    assert.equal(calls.length, 1, "writes must not be retried");

    globalThis.fetch = async () => new Response(JSON.stringify([{ Error: "Invalid token", AvisoComentarioID: 0 }]), { status: 200 });
    await assert.rejects(client.nuevoComentarioAviso({ avisoID: 2420595, message: "hola" }), /Invalid token/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("list_aviso_comments returns mapped comments without internal identifiers", async () => {
  await withServer(async (client, calls) => {
    const listed = new Set((await client.listTools()).tools.map((tool) => tool.name));
    assert.equal(listed.has("list_aviso_comments"), true);
    assert.equal(listed.has("add_aviso_comment"), true);
    assert.equal(listed.has("preview_comment"), false);
    assert.equal(listed.has("submit_comment"), false);

    const result = await client.callTool({ name: "list_aviso_comments", arguments: { avisoID: 2420595 } });
    assert.equal(result.isError, undefined, responseText(result));
    const text = responseText(result);
    assert.deepEqual(JSON.parse(text), {
      avisoID: 2420595,
      total: 1,
      comentarios: [
        {
          AvisoComentarioID: 193990,
          FechaComentario: "2026-12-21T23:01:51.75",
          Autor: "David",
          Comentario: "Sigue llena",
          Publico: true,
          UrlImage: null,
          UrlFotoComentario: "https://blob.example/comment.png",
        },
      ],
    });
    for (const marker of ["CiudadanoID", "UsuarioID", "330055", "12149"]) {
      assert.equal(text.includes(marker), false, `comment list must not expose ${marker}`);
    }
    assert.deepEqual(calls.list, [2420595]);

    calls.list.length = 0;
    for (const badArgs of [{}, { avisoID: "abc" }, { avisoID: 0 }, { avisoID: -3 }, { avisoID: 1.5 }]) {
      const rejected = await client.callTool({ name: "list_aviso_comments", arguments: badArgs });
      assert.equal(rejected.isError, true);
    }
    assert.deepEqual(calls.list, []);
    assert.deepEqual(calls.other, []);
  });

  await withServer(async (client) => {
    const result = await client.callTool({ name: "list_aviso_comments", arguments: { avisoID: 7 } });
    assert.equal(result.isError, undefined, responseText(result));
    assert.deepEqual(JSON.parse(responseText(result)), { avisoID: 7, total: 0, comentarios: [] });
  }, { comments: [] });
});

test("add_aviso_comment previews without side effects and confirms only its bound payload", async () => {
  await withServer(async (client, calls) => {
    const image = FIXTURE_IMAGE.toString("base64");
    const previewResult = await client.callTool({
      name: "add_aviso_comment",
      arguments: { avisoID: 2420595, message: "  Sigue llena  ", image_base64: image },
    });
    assert.equal(previewResult.isError, undefined, responseText(previewResult));
    const preview = JSON.parse(previewResult.content[0].text);
    assert.equal(preview.phase, "preview");
    assert.equal(preview.avisoID, 2420595);
    assert.equal(preview.comentario, "Sigue llena");
    assert.equal(preview.publico, true);
    assert.equal(preview.foto_adjunta, true);
    assert.ok(preview.preview_token);
    assert.equal(previewResult.content[1].type, "image");
    assert.deepEqual(calls, { list: [], upload: [], submit: [], other: [] });

    for (const badArgs of [
      { avisoID: 2420595, message: "   " },
      { avisoID: 2420595 },
      { avisoID: 0, message: "hola" },
      { avisoID: 2420595, message: "hola", publico: "yes" },
      { avisoID: 2420595, message: "hola", image_path: "/tmp/a.png", image_base64: image },
    ]) {
      const rejected = await client.callTool({ name: "add_aviso_comment", arguments: badArgs });
      assert.equal(rejected.isError, true);
    }
    assert.deepEqual(calls, { list: [], upload: [], submit: [], other: [] });

    const notConfirmed = await client.callTool({
      name: "add_aviso_comment",
      arguments: { preview_token: preview.preview_token, confirm: true, human_confirmed: false },
    });
    assert.equal(notConfirmed.isError, true);
    const changed = await client.callTool({
      name: "add_aviso_comment",
      arguments: { preview_token: preview.preview_token, confirm: true, human_confirmed: true, message: "cambiado" },
    });
    assert.equal(changed.isError, true);
    assert.deepEqual(calls, { list: [], upload: [], submit: [], other: [] });

    const accepted = await client.callTool({
      name: "add_aviso_comment",
      arguments: { preview_token: preview.preview_token, confirm: true, human_confirmed: true },
    });
    assert.equal(accepted.isError, undefined, responseText(accepted));
    const result = JSON.parse(responseText(accepted));
    assert.equal(result.phase, "submitted");
    assert.equal(result.estado, "ENVIADO_EXITOSAMENTE");
    assert.equal(result.resultado.AvisoComentarioID, 77);
    assert.equal(calls.upload.length, 1);
    assert.equal(calls.submit.length, 2);
    assert.deepEqual(calls.submit, [
      { avisoID: 2420595, message: "Sigue llena", publico: true },
      { avisoID: 2420595, message: "fixture-photo-url", publico: true },
    ]);
    assert.equal(Object.hasOwn(calls.submit[0], "fotoComentario"), false);
    assert.equal(Object.hasOwn(calls.submit[1], "fotoComentario"), false);
    assert.equal(result.resultado.Comentario, "fixture-photo-url");
    assert.equal(result.comentario_texto.Comentario, "Sigue llena");
    assert.equal(result.comentario_foto.Comentario, "fixture-photo-url");

    const replay = await client.callTool({
      name: "add_aviso_comment",
      arguments: { preview_token: preview.preview_token, confirm: true, human_confirmed: true },
    });
    assert.equal(replay.isError, true);
    assert.equal(calls.submit.length, 2, "replay must not publish again");
    assert.equal(calls.upload.length, 1);
    assert.deepEqual(calls.other, []);
  });
});

test("add_aviso_comment publishes text-only internal comments without uploading", async () => {
  await withServer(async (client, calls) => {
    const previewResult = await client.callTool({
      name: "add_aviso_comment",
      arguments: { avisoID: 2420595, message: "Nota interna", publico: false },
    });
    assert.equal(previewResult.isError, undefined, responseText(previewResult));
    const preview = JSON.parse(responseText(previewResult));
    assert.equal(preview.phase, "preview");
    assert.equal(preview.publico, false);
    assert.equal(preview.foto_adjunta, false);
    assert.match(preview.visibilidad, /interno/i);
    assert.equal(previewResult.content.length, 1);
    assert.deepEqual(calls, { list: [], upload: [], submit: [], other: [] });

    const accepted = await client.callTool({
      name: "add_aviso_comment",
      arguments: { preview_token: preview.preview_token, confirm: true, human_confirmed: true },
    });
    assert.equal(accepted.isError, undefined, responseText(accepted));
    assert.equal(calls.upload.length, 0);
    assert.equal(calls.submit.length, 1);
    assert.deepEqual(calls.submit[0], { avisoID: 2420595, message: "Nota interna", publico: false });
    assert.equal(Object.hasOwn(calls.submit[0], "fotoComentario"), false);
  });
});

test("ambiguous comment failure burns the preview and points to list_aviso_comments", async () => {
  await withServer(async (client, calls) => {
    const previewResult = await client.callTool({
      name: "add_aviso_comment",
      arguments: { avisoID: 2420595, message: "Texto que quizá se publicó" },
    });
    const preview = JSON.parse(responseText(previewResult));

    const failed = await client.callTool({
      name: "add_aviso_comment",
      arguments: { preview_token: preview.preview_token, confirm: true, human_confirmed: true },
    });
    assert.equal(failed.isError, true);
    const failedText = responseText(failed);
    assert.match(failedText, /NO confirmada/);
    assert.match(failedText, /ambiguo/);
    assert.match(failedText, /list_aviso_comments/);

    const replay = await client.callTool({
      name: "add_aviso_comment",
      arguments: { preview_token: preview.preview_token, confirm: true, human_confirmed: true },
    });
    assert.equal(replay.isError, true);
    assert.equal(calls.submit.length, 1);
  }, { failWith: new GecorApiError(502, "Incident/newComentarioAviso", "gateway error") });
});

test("rejected comment write reports a definite failure without the ambiguous warning", async () => {
  await withServer(async (client) => {
    const previewResult = await client.callTool({
      name: "add_aviso_comment",
      arguments: { avisoID: 2420595, message: "No debería existir" },
    });
    const preview = JSON.parse(responseText(previewResult));
    const failed = await client.callTool({
      name: "add_aviso_comment",
      arguments: { preview_token: preview.preview_token, confirm: true, human_confirmed: true },
    });
    assert.equal(failed.isError, true);
    const text = responseText(failed);
    assert.match(text, /NO confirmada/);
    assert.doesNotMatch(text, /ambiguo/);
  }, { failWith: new GecorApiError(400, "Incident/newComentarioAviso", "bad request") });
});

test("a failed photo upload publishes neither the text nor the photo comment", async () => {
  await withServer(async (client, calls) => {
    const previewResult = await client.callTool({
      name: "add_aviso_comment",
      arguments: { avisoID: 2420595, message: "Texto que no debe quedar solo", image_base64: FIXTURE_IMAGE.toString("base64") },
    });
    const preview = JSON.parse(responseText(previewResult));
    const failed = await client.callTool({
      name: "add_aviso_comment",
      arguments: { preview_token: preview.preview_token, confirm: true, human_confirmed: true },
    });
    assert.equal(failed.isError, true);
    assert.match(responseText(failed), /falló la subida de la foto/);
    assert.equal(calls.submit.length, 0, "no comment may be published when the upload fails");
  }, { uploadError: new GecorApiError(500, "Incident/guardarFotoBase64", "boom") });
});
