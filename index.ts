// Supabase Edge Function: admin-set-password
//
// Mantiene sincronizada la contraseña REAL de Supabase Auth (la que usa la
// app por dentro para leer/escribir con permisos, vía supaAuthLogin) con la
// contraseña que un admin/super cambia desde Admin > Usuarios en la app.
//
// Antes de esto, cambiar la contraseña de un usuario ahí solo actualizaba la
// tabla 'usuarios' -- su cuenta de Supabase Auth se quedaba con la
// contraseña VIEJA para siempre, dejándolo con acceso real roto en silencio
// (caso Marco Díaz, 2026-12-30: el login de la app lo dejaba entrar, pero
// todas sus pantallas de datos reales le salían vacías o "Sin conexión").
//
// Diseño: esta función es la ÚNICA pieza que toca la llave de administrador
// de Supabase (SUPABASE_SERVICE_ROLE_KEY) -- Supabase se la inyecta sola como
// variable de entorno a cada Edge Function, nunca hay que pegarla en ningún
// lado. La app nunca ve ni guarda esa llave; solo llama a esta URL con el
// token real de quien esté usando la app en ese momento.
//
// Seguridad: valida que quien llama (por su propio token real de sesión) sea
// admin o super en la tabla 'usuarios' antes de tocar cualquier cosa.
//
// Despliegue (una sola vez): Dashboard de Supabase > Edge Functions > Create
// a new function > nombrarla "admin-set-password" > pegar este archivo
// completo > Deploy. No hace falta configurar ningún secreto aparte.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function respond(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return respond({ error: "Método no permitido" }, 405);
  }

  try {
    const authHeader = req.headers.get("Authorization") || "";
    const callerToken = authHeader.replace(/^Bearer\s+/i, "");
    if (!callerToken) {
      return respond({ error: "Falta token de sesión" }, 401);
    }

    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

    // 1) Identificar quién llama, a partir de su propio token real.
    const { data: callerData, error: callerErr } = await admin.auth.getUser(callerToken);
    if (callerErr || !callerData?.user?.email) {
      return respond({ error: "Token inválido o expirado -- vuelve a iniciar sesión e intenta de nuevo" }, 401);
    }
    const callerEmail = callerData.user.email.toLowerCase();

    // 2) Confirmar que quien llama es admin/super en la tabla 'usuarios'
    //    (se consulta con la llave de administrador, sin depender de RLS).
    const { data: callerRow, error: rowErr } = await admin
      .from("usuarios")
      .select("rol")
      .ilike("email", callerEmail)
      .maybeSingle();
    if (rowErr) {
      return respond({ error: "Error verificando permisos: " + rowErr.message }, 500);
    }
    if (!callerRow || (callerRow.rol !== "admin" && callerRow.rol !== "super")) {
      return respond({ error: "Sin permisos para esta acción" }, 403);
    }

    // 3) Leer el cuerpo. Dos modos:
    //    - { action: "audit" }                      -> revisa a TODOS
    //    - { email, nueva_password }                 -> sincroniza a uno
    const body = await req.json().catch(() => ({}));

    if (body.action === "audit") {
      return await auditarTodos(admin);
    }

    const targetEmail = String(body.email || "").trim().toLowerCase();
    const nuevaPassword = String(body.nueva_password || "");
    if (!targetEmail || nuevaPassword.length < 4) {
      return respond({ error: "Datos incompletos (correo y/o contraseña inválidos)" }, 400);
    }

    // 4) Buscar la cuenta de Supabase Auth por correo -- la API de admin no
    //    siempre ofrece filtro directo por correo en todas las versiones,
    //    así que se recorre la lista paginada hasta encontrarla.
    const targetUid = await buscarUidPorCorreo(admin, targetEmail);
    if (!targetUid) {
      return respond({ error: "No existe una cuenta de Supabase Auth con ese correo -- créala primero en Authentication > Users" }, 404);
    }

    // 5) Actualizar la contraseña real de Supabase Auth.
    const { error: updErr } = await admin.auth.admin.updateUserById(targetUid, { password: nuevaPassword });
    if (updErr) {
      return respond({ error: "No se pudo actualizar: " + updErr.message }, 500);
    }

    return respond({ ok: true });
  } catch (e) {
    return respond({ error: String(e) }, 500);
  }
});

// Busca el UID de Supabase Auth de un correo, recorriendo la lista paginada
// de usuarios (la API de admin no siempre ofrece filtro directo por correo).
async function buscarUidPorCorreo(admin: ReturnType<typeof createClient>, email: string): Promise<string | null> {
  for (let page = 1; page <= 20; page++) {
    const { data: listData, error: listErr } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (listErr) return null;
    const found = listData.users.find((u) => (u.email || "").toLowerCase() === email);
    if (found) return found.id;
    if (listData.users.length < 200) break; // ya no hay más páginas
  }
  return null;
}

// Revisa, uno por uno, a todos los usuarios activos de la tabla 'usuarios'
// que tengan correo y contraseña guardados: intenta un inicio de sesión real
// contra Supabase Auth con esos mismos datos (sin guardar ni devolver ningún
// token -- solo se prueba y se descarta) para saber si su acceso real sigue
// sincronizado con la contraseña que tienen guardada en la app, igual que le
// pasaba a Marco Díaz (2026-12-30) en silencio.
async function auditarTodos(admin: ReturnType<typeof createClient>) {
  const { data: filas, error: filasErr } = await admin
    .from("usuarios")
    .select("username,nombre,rol,email,password_hash,activo");
  if (filasErr) {
    return respond({ error: "Error leyendo usuarios: " + filasErr.message }, 500);
  }

  const resultados: Array<{ username: string; nombre: string; estado: string }> = [];

  for (const u of filas || []) {
    if (u.activo === false) continue;
    const nombre = u.nombre || u.username;
    if (!u.email) {
      resultados.push({ username: u.username, nombre, estado: "sin_correo" });
      continue;
    }
    if (!u.password_hash) {
      resultados.push({ username: u.username, nombre, estado: "sin_password" });
      continue;
    }
    try {
      const r = await fetch(SUPABASE_URL + "/auth/v1/token?grant_type=password", {
        method: "POST",
        headers: { apikey: SERVICE_ROLE_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ email: u.email, password: u.password_hash }),
      });
      if (r.ok) {
        resultados.push({ username: u.username, nombre, estado: "ok" });
      } else {
        const j = await r.json().catch(() => ({}));
        if (j && j.error_code === "invalid_credentials") {
          resultados.push({ username: u.username, nombre, estado: "desincronizado" });
        } else {
          resultados.push({ username: u.username, nombre, estado: "error:" + (j.error_code || r.status) });
        }
      }
    } catch (e) {
      resultados.push({ username: u.username, nombre, estado: "error_red" });
    }
  }

  return respond({ ok: true, resultados });
}
