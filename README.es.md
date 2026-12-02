<div align="center">

<img src="docs/assets/banner-dsh-deepseek-web-login.jpg" alt="dsh-deepseek-web-login — impulsa agentes DSH con un inicio de sesión web de chat.deepseek.com" width="900">

[中文](README.md) · [English](README.en.md) · [**Español**](README.es.md)

[![Licencia](https://img.shields.io/badge/license-Apache--2.0-263146?style=flat-square&labelColor=0b1220)](LICENSE)
[![DSH Plugin](https://img.shields.io/badge/DSH-plugin-4f46e5?style=flat-square&labelColor=0b1220)](https://github.com/deepseek-ai/deepseek-harness)
[![Provider](https://img.shields.io/badge/provider-deepseek--web-06b6d4?style=flat-square&labelColor=0b1220)](#modelos)
[![Pruebas](https://img.shields.io/badge/tests-111%20assertions-10b981?style=flat-square&labelColor=0b1220)](#pruebas)
[![CI](https://github.com/cv-superding/dsh-deepseek-web-login/actions/workflows/ci.yml/badge.svg)](https://github.com/cv-superding/dsh-deepseek-web-login/actions/workflows/ci.yml)
[![Lanzamiento](https://img.shields.io/github/v/release/cv-superding/dsh-deepseek-web-login?style=flat-square&labelColor=0b1220&color=f59e0b)](https://github.com/cv-superding/dsh-deepseek-web-login/releases)
[![Estado](https://img.shields.io/badge/status-unofficial%20%C2%B7%20use%20at%20your%20own%20risk-ef4444?style=flat-square&labelColor=0b1220)](#aviso-legal)
[![PRs](https://img.shields.io/badge/PRs-welcome-brightgreen?style=flat-square&labelColor=0b1220)](#contributing)

**Plugin no oficial de DSH: usa los modelos web de chat.deepseek.com como provider LLM de DSH — captura del inicio de sesión en el navegador, resolución de PoW, streaming SSE, llamadas a herramientas basadas en prompts y entrada de imágenes. Sin clave de API.**

</div>

---

## Qué es

DSH (DeepSeek Harness) llega a los modelos a través de los **provider adapters** en `ctx.llm`. Este proyecto implementa el
provider `deepseek-web` — no llama a la API oficial. Reutiliza tu **sesión web ya iniciada**:
los desafíos de prueba de trabajo (proof-of-work), las sesiones de chat, el streaming SSE y la carga de archivos pasan todos por los
endpoints privados del cliente web.

Así que puedes elegir `DeepSeek 网页 · 快速模式` (modo rápido web) en el selector de modelos y ejecutar agentes DSH con la
cuota web gratuita.

<img src="docs/assets/architecture.svg" alt="Arquitectura y flujo de datos" width="1000">

### Diagnóstico: capa de transporte (`net.fetch` / huella TLS)

Las solicitudes web salen hoy por el `fetch` de Node (undici), cuya huella de TLS/HTTP2 difiere
**estructuralmente** de la de un navegador real (medido: JA4 `h1` vs `h2`, sin GREASE, 3 veces más cifrados).
Para comprobar si es viable cambiar a la pila de red de Chromium, ejecuta la sonda — **consumo cero de cuota por
defecto** (sin generación, sin mensajes):

```bash
# The host process HTTP endpoint is only reachable from DSH's own same-origin page,
# so this path goes through a file instead:
echo '{"mode":"probe"}' > "$HOME/.dsh/web-login/probe-request.json"
# Restart DSH; the log will contain  deepseek-web: [net-fetch 探测] {...}
```

| Paso | Campos | Condición de aprobación |
|---|---|---|
| ① huella | `ja4` / `http_version` / `http2_hash` | pasa a ser `t13d…h2…` con GREASE = coincide con Chrome |
| ② streaming | `hasBody` / `chunks` / `abortedEarly` | todos en true; de lo contrario el SSE es imposible |
| ③ auth | `status` / `body` | 200 con la cuenta legible = las cabeceras y las cookies pasan |

Usa `"mode":"stream"` en su lugar para verificar además el SSE de DeepSeek de extremo a extremo (**consume algo de cuota**).
El archivo se renombra a `probe-request.json.done-<timestamp>` una vez consumido, así que se ejecuta solo una vez.

## Cómo funciona (y por qué no es un "proxy inverso")

Las dos preguntas que más nos llegan: **¿maneja el DOM o intercepta las solicitudes de la página? ¿Es un proxy
inverso?** Ninguna de las dos. Construye las solicitudes por su cuenta y las envía directamente a los endpoints
privados de la app web. La etiqueta precisa es un **cliente no oficial de la API privada de la app web**.

| Etapa | Qué ocurre | Cómo |
| --- | --- | --- |
| **① Captura del inicio de sesión** (una vez) | Abre una ventana de navegador sobre un **perfil aislado** para que inicies sesión y luego lee una copia de las cabeceras que la propia página envía: `Authorization: Bearer`, cookies del dominio, las cabeceras anti-bot `x-hif-dliq` / `x-hif-leim` y un conjunto de `x-client-*` | `webRequest.onBeforeSendHeaders` de Electron |
| **② Construcción de la solicitud** (en cada llamada) | Ensambla él mismo el `POST /api/v0/chat/completion`; resuelve el PoW por su cuenta: pide `create_pow_challenge`, calcula la respuesta con el WASM de SHA3 y la envía como `x-ds-pow-response` | el cliente HTTP propio del plugin |
| **③ Envío** | Sale por la **pila de red de Chromium** por defecto (`net.fetch` de Electron), de modo que las huellas de TLS / HTTP2 coinciden con las de un navegador real; se puede volver a Node | consulta "Transporte" más abajo |
| **④ Parseo y puente** | Decodifica él mismo las tramas SSE `response/fragments` y separa el razonamiento del texto de respuesta; las llamadas a herramientas usan un **protocolo basado en prompts** (la app web no tiene function calling nativo) | parser propio |

**Solo el paso ① toca algo parecido a la "interceptación"** — y es una lectura más la limpieza de nuestras propias
huellas: el mismo callback elimina el marcado de Electron (UA y UA-CH) de las cabeceras, porque de lo contrario la
página marca el entorno como sospechoso. Nunca reescribe las solicitudes propias de la página ni reenvía nada, y
solo se aplica durante ese único inicio de sesión. **Una vez que hayas iniciado sesión, la ventana puede cerrarse y el
plugin sigue funcionando.**

### Por qué no es un "proxy inverso"

Un proxy inverso es un **intermediario**: el cliente cree que está hablando con el servidor de origen mientras que
la solicitud se reenvía a través de otro salto. Aquí no hay intermediario — **el plugin es el cliente**, que habla
con DeepSeek como lo hace la app web. Sin capa de reenvío y sin ningún servicio local adicional que ejecutar.

### En qué se diferencia de las dos alternativas habituales

| | Automatización del DOM (p. ej. cuckoo-code) | Hooking de solicitudes (extensión del navegador, p. ej. deepseek-pp) | Este plugin |
| --- | --- | --- | --- |
| **Quién envía la solicitud** | **La página** | **La página** | **El propio plugin** |
| De dónde sale la sesión | Inicias sesión dentro de su ventana | La sesión de tu navegador habitual | Capturada una vez, guardada localmente |
| Cuando el sitio se rediseña | Los selectores se rompen | Solo depende de las rutas de los endpoints | Solo depende de los endpoints, nunca toca el DOM |
| El navegador debe seguir abierto | Sí | Sí | **No** |

Ambas alternativas comparten una propiedad: **el navegador envía las solicitudes**. Este plugin es el que envía.
El contrapeso es que los cambios en los endpoints requieren actualizaciones; lo que ganas es independencia del DOM y
operación en segundo plano sin supervisión.

## Capturas de pantalla

El panel de ajustes está dividido en **7 pestañas** (una página a la vez): **Cuenta** (estado del inicio de sesión /
cuenta actual / **biblioteca de cuentas** / token manual) · **Modelos** (modelos disponibles /
prueba de conectividad) · **Anti-throttling** (ritmo de las solicitudes / limpieza de sesiones con tres rangos /
**registro de llamadas**) · **Transporte** (huella + prueba con un clic) · **Contexto** (reenvío completo / incremental
encadenado) · **Acerca de** (versión y actualizaciones / ubicaciones de los datos / riesgos).
La franja de aviso de las acciones está por encima de la barra de pestañas, así que sigue visible desde cualquier
pestaña.

Panel de ajustes (captura real, tomada antes de dividir las pestañas): cuenta actual / estado del inicio de sesión
(registro del adapter, origen de las credenciales, PoW WASM, verificación del lado del servidor) / tres vías de inicio
de sesión (Microsoft Edge · navegador por defecto · recuperar desde una ventana con sesión iniciada) / token manual.

<img src="docs/assets/screenshot-settings.png" alt="Panel de ajustes de DSH · Inicio de sesión web de DeepSeek (captura real)" width="820">

La página de estadísticas de uso de DSH en el canal web gratuito — 10.4M tokens / 164 llamadas en un solo día:

<img src="docs/assets/screenshot-usage-stats.png" alt="Estadísticas de uso de DSH · canal gratuito deepseek-web" width="820">

## Características

| | |
|---|---|
| 🔐 **Login web, sin clave de API** | Inicia sesión normalmente dentro de una ventana de Electron sobre su propia partición persistente; el plugin captura en segundo plano el `Authorization` real, las cookies, las cabeceras de huella `x-hif-*` y las cabeceras de versión del cliente (nunca toca tu contraseña) |
| 🧩 **Resolución de PoW** | `create_pow_challenge` + el `wasm_solve` del propio `sha3_wasm_bg.*.wasm` de DeepSeek, con descubrimiento automático de la URL del WASM (el hash cambia entre despliegues) |
| 🌊 **Streaming** | Maneja tanto el formato `response/fragments` (THINK/RESPONSE) como las rutas directas `thinking_content`/`content`, incluidos `{o:"APPEND"}` y las continuaciones `{v}` a secas; deduplicación del stream lógico para que las instantáneas nunca se emitan dos veces |
| 🛠 **Llamadas a herramientas** | El endpoint web no tiene function calling nativo → un protocolo JSON basado en prompts más un filtro de streaming (marcadores entre fragmentos, bloques delimitados, llamadas múltiples, repliegue ante falsos positivos) que sintetiza bloques `tool-call` y `finish: tool-calls`; las definiciones de herramientas se emiten con un presupuesto de 56k caracteres y, cuando ese presupuesto se supera, **se listan los nombres de las herramientas omitidas** junto con una instrucción de no adivinar sus parámetros |
| 🛡 **Deriva cubierta por partida doble** | Las instrucciones prohíben explícitamente el marcado XML/DSML (el modelo rechaza ese formato por sí solo) y el parser acepta tanto la familia JSON como la XML/DSML (prefijo `|DSML|`, etiquetas `dsml-` con guion, `<invoke>` a secas, CDATA) |
| 🩹 **Reparación indulgente del JSON** | Los modelos escriben rutas de Windows con barras invertidas simples: `\A` es un escape ilegal mientras que `\r` es legal y convertiría `\resources` en un retorno de carro silenciosamente. Una cadena de candidatos de reparación restaura las rutas literalmente; si nada se puede parsear, el texto pasa tal cual — **nunca se descarta contenido en silencio** |
| 🖼 **Entrada de imágenes** | No es entrada multimodal nativa: las imágenes se suben mediante `/api/v0/file/upload_file` y se referencian con `ref_file_ids`. La misma imagen que aparece más de una vez en el historial se deduplica (el servidor rechaza los ids duplicados). Verificado con un PNG generado con rojo a la izquierda y azul a la derecha — el modelo respondió "izquierda=rojo, derecha=azul" |
| 🧹 **Higiene de sesión** | Una sesión de chat temporal por llamada, eliminada después. Verificado: la lista de chats web es idéntica byte a byte antes y después |
| 🎛 **Panel de ajustes** | Estado, login en el navegador, recuperar desde una ventana, token manual, prueba de conectividad (API del host en `/deepseek-web-login/api/*`) |
| 🔓 **Cerrar sesión / cambiar de cuenta** | Una tarjeta dedicada de "cuenta actual": **cerrar sesión** — que además limpia el almacenamiento de chat.deepseek.com dentro de la partición de Electron, de modo que la sesión desaparece de verdad y puedes iniciar sesión como otra persona — más "cerrar sesión e iniciar sesión con otra cuenta". Confirmación en dos pasos, para que no haya cierres de sesión accidentales |

<img src="docs/assets/tool-bridge.svg" alt="Puente del protocolo de llamadas a herramientas" width="1000">

## Inicio rápido

```bash
# A: from the release tarball (recommended, no build step)
dsh plugin --profile desktop add ./dsh-deepseek-web-login-0.1.3.tgz

# B: git install (requires github.com reachability)
dsh plugin --profile desktop add github:cv-superding/dsh-deepseek-web-login

# C: install from npm (no git, no build step)
#   confirm it is published first: npm view dsh-deepseek-web-login version  (else use A/B)
dsh plugin --profile desktop add dsh-deepseek-web-login
```

> ⚠️ **Si "Actualizar" en el mercado de plugins de DSH falla** (informando `update failed and restoration of the
> previous build could not be verified`, con un paréntesis sobre "el commit exacto de GitHub anterior a la
> actualización"), ese paréntesis solo explica **por qué no estuvo disponible el rollback automático** — no es
> la causa. Este plugin solo se publicó con una **fuente de instalación por git**, así que la actualización clona
> GitHub y una actualización fallida no se puede revertir. Alternativas (cualquiera de estas, sin esperar al
> mercado):

```bash
# 1) Install an exact tag (steadier than HEAD — never tripped by an intermediate commit)
dsh plugin --profile desktop add github:cv-superding/dsh-deepseek-web-login#v0.2.0

# 2) Use the release tarball (no git at all; download the matching tgz from the Releases page)
dsh plugin --profile desktop add ./dsh-deepseek-web-login-0.2.0.tgz

# 3) Install from npm (no git, no build step; check `npm view dsh-deepseek-web-login version` first)
dsh plugin --profile desktop add dsh-deepseek-web-login
```

> La entrada del catálogo es actualmente `npm: null` (**no publicado en npm**), y por eso las instalaciones pasan
> por git. El paquete en sí está listo (se quitó `private`, se añadió `repository` — esto último es un requisito
> indispensable para que el catálogo reconozca un paquete de npm). Una vez publicado, el catálogo vuelve a
> sondear a diario (un veredicto de "no publicado" caduca tras un día) y cambia a la vía de npm
> (comparación de versión + tarball, sin git local). Si todavía muestra el comando de git, dale un día —
> o usa la opción 3 de arriba.

### 2. Inicia sesión una vez

`--profile desktop` es el perfil que usa DSH Desktop (la app de Electron); usa `--profile web` para un perfil web.
Reinicia DSH — el plugin se ensambla como un bundle y se carga automáticamente.

Después: **Settings → DeepSeek 网页登录 → 浏览器窗口登录**, inicia sesión normalmente en la ventana que se abre
(teléfono / correo / código de verificación funcionan todos). La ventana se cierra sola una vez capturadas las
credenciales. Por último elige el provider **`DeepSeek 网页版（免费）`** → `DeepSeek 网页 · 快速模式` en el selector de
modelos.

> ⚠️ **Una ventana de chat por cuenta**: ejecutar varias ventanas contra la misma cuenta activa un bloqueo temporal
> del lado web (1 día). Usa una cuenta por ventana o mueve las ventanas sobrantes a otro provider — consulta
> [Limitaciones conocidas](#limitaciones-conocidas).

Las credenciales viven solo en tu máquina (`~/.dsh/web-login/deepseek-auth.json`), nunca en este repositorio. La
opción **cuenta actual → cerrar sesión** del panel las elimina (junto con el almacenamiento de la partición) con un
clic.

En el modo de token manual, el panel muestra "cookie / cabeceras de fingerprint no capturadas" — se espera en esta vía
(solo tiene el token Bearer) y está verificado que funciona de extremo a extremo: la validación, la resolución de PoW
y una completación real tienen éxito. Cambia al login en el navegador si alguna vez te topas con errores frecuentes
`AUTH` / `40003`.
> 💡 **El botón de login en el navegador borra primero el estado de sesión anterior** — maneja un perfil
> dedicado (`~/.dsh/web-login/browser-profile`, que nunca lee ni escribe tus cookies ni tu historial habitual de
> Edge), así que la ventana siempre se abre en una página de login limpia. Si prefieres reutilizar una sesión que
> todavía siga vigente, usa **Volver a iniciar sesión** en la fila de la cuenta — esa vía la conserva a propósito.

Si se pierden, **Recuperar desde la ventana con sesión iniciada** reutiliza la partición persistente — no hace
falta volver a iniciar sesión.

## Modelos

Tomados de la propia configuración del servidor de la cuenta (`GET /api/v0/client/settings?scope=model` → `model_configs`,
configVersion 81 en el momento de redactar esto): solo `default` (modo rápido) está habilitado y es conmutable; `expert` y
`vision` están **deshabilitados del lado del servidor y fusionados con el modo rápido**.

El plugin expone por lo tanto dos entradas — que **no son dos modelos**, sino dos preajustes del mismo interruptor
`thinking_enabled`:

| model id | thinking | Ideal para |
|---|---|---|
| `deepseek-chat` | apagado | llamadas a herramientas, reescritura, recuperación — lo más rápido y lo más barato |
| `deepseek-reasoner` | encendido | matemáticas, depuración en varios pasos, planificación — razona primero (se transmite como bloques de razonamiento) |

Contexto (verificado campo por campo el 2026-09-11 vía `GET /api/v0/client/settings?scope=model`, configVersion 81):

- Límite estricto de entrada por solicitud: `input_character_limit = 2621440` caracteres (≈2.5 MiB)
- Presupuesto de tokens de los adjuntos (`file_feature`): `token_limit = 890880` — **esto no es la ventana de
  contexto**. Alguna vez se confundió con una (890880 = 870×1024, así que una presentación con ÷1024 se lee como
  "870K"). El servidor no expone ningún campo de contexto total, así que `contextWindow` se fija en el 1M anunciado
  (`1048576`).

## Configuración

| Campo | Por defecto | Significado |
|---|---|---|
| `maxPromptChars` | `400000` | Presupuesto de caracteres del prompt (el exceso se trunca por el medio, conservando el system prompt, el protocolo de herramientas y los turnos más recientes). ⚠️ **Aumentarlo incrementa claramente el riesgo de ser limitado por cuota**; rango `[120000, 1500000]`, y el valor por defecto está deliberadamente **lejos** del techo |
| `maxRefImages` | `24` | Cuántas imágenes puede llevar una solicitud (longitud de `ref_file_ids`). El endpoint web limita ese lote (medido: 40 pasan, 52 se rechazan); pasarse rechaza el **turno completo**, y entonces **todos los turnos posteriores de esa conversación fallan** porque las imágenes siguen en el historial. Por eso solo se envían las N más recientes; las omitidas se marcan con `[earlier image omitted]` en el prompt. `0` = sin límite (**no recomendado**). ⚠️ Esa "cantidad de N imágenes" es en realidad **N entradas de contenido de imagen**: cada `read_image` del modelo, y cada re-renderizado o recorte que cambie los bytes, suma una — así que suele ser mucho más que la cantidad de imágenes que pegaste tú. Desde 0.1.79 el aviso dice "N entradas de contenido de imagen". Desde 0.1.81 se muestra en una **escalera** en su lugar: siempre la primera vez, y luego solo cuando la cantidad de entradas omitidas se ha duplicado (y ha crecido al menos 10) — el "solo una vez por cada tamaño de recorte idéntico" de 0.1.79 no bastaba, porque esa firma contenía el total creciente. Así que son avisos O(log n) por conversación en lugar de uno por turno |
| `idleTimeoutMs` | `120000` | Tiempo de espera de inactividad del SSE |
| `deleteWebSessions` | `true` | Eliminar la sesión de chat web temporal después de cada llamada |
| `autoContinue` | `true` | Continuar automáticamente cuando una respuesta se corta a media frase (se anexa sin costuras a la misma respuesta). El carácter final decide: `，` `、` `；` `：` (y sus formas ASCII) significan "claramente incompleto" y disparan una continuación; la puntuación de fin de frase (`。` `！` `？` `）` …) se cuenta como completa — incluidos los `…`, ya que un elipsis puede ser un final deliberado. También gobierna la ronda correctiva que se usa cuando el modelo escribe un programa de herramientas en el texto visible en vez de emitir una llamada a herramienta |
| `maxContinuations` | `2` | Máximo de rondas de continuación automática (cada ronda es una solicitud web nueva, así que consume más de la cuota gratuita) |
| `minRequestIntervalMs` | **`2000`** | Límite inferior del intervalo entre dos llamadas web, medido desde el momento en que **terminó** la anterior |
| `maxRequestIntervalMs` | **`4000`** | Límite superior; la espera real se elige **al azar** dentro del rango (límites iguales = intervalo fijo) |
| `allowConcurrent` | **`false`** | Permitir solicitudes concurrentes en una misma cuenta. Desactivado por defecto: las llamadas se encolan (FIFO) |
| `sessionCleanup` | **`deferred`** | Limpieza de las sesiones temporales: `immediate` (borrar 1.5 s después de cada llamada) / `deferred` (por lotes, por defecto) / `keep` (no borrar nunca) |
| `sessionCleanupDelayMs` | `90000` | deferred: espera máxima antes de vaciar la cola (valor escalar de respaldo cuando no hay rango definido) |
| `sessionCleanupBatchSize` | `8` | deferred: vaciar en cuanto haya esta cantidad de sesiones encoladas (valor escalar de respaldo) |
| `cleanupBatch` | `6~10` (aleatorio) | deferred: **rango** para el umbral de la cola. Cuántas en esta ronda = se vuelve a sortear en cada vaciado |
| `cleanupDelayMs` | `60000~120000` (aleatorio) | deferred: **rango** para la espera máxima (ms). Se vuelve a sortear en cada vaciado |
| `cleanupGapMs` | `800~2500` (aleatorio) | deferred: **rango** para el intervalo entre dos solicitudes de borrado adyacentes (ms). Se vuelve a sortear en cada borrado |
| `transport` | **`chromium`** | Transporte: `chromium` = `net.fetch` de Electron (huella idéntica a la del navegador) / `node` = fetch de Node |
| `contextMode` | **`full`** | Alimentación del contexto: `full` = reenviar el prompt completo en cada turno / `chained` = enviar solo el delta y colgarlo de la respuesta anterior (consulta abajo) |
| `probeIntervalMs` | `1800000` | Intervalo de la sonda de solo lectura del estado de login (ms); `0` la desactiva. Usa `users/current`, cuota cero |

> ⚠️ **`maxPromptChars` es una válvula de throttling, no un mando de "cuanto más grande mejor".**
> La API web es **sin estado**: cada turno reenvía la **transcript completa**, así que ese techo fija directamente el
> tamaño de cada solicitud. Medido dentro de una sola conversación, una solicitud creció de 9.7k a **293k tokens**;
> dejar el valor por defecto en 1.5 M de caracteres (≈1 M de tokens de chino) significa que el propio valor por defecto
> permite "llenar todo el contexto de 1 M de una sola vez". Cuatro de nuestras propias cuentas quedaron limitadas
> por cuota en dos días, y el tamaño de la solicitud es el principal sospechoso. **Así que desde 0.1.76 el valor por
> defecto es 400 000** (≈270k tokens — de sobra para tareas largas). Todavía puedes aumentarlo (el techo sigue en
> 1.5 M), pero lee eso como **cambiar la estabilidad de la cuenta por memoria más larga**: si de verdad necesitas
> contexto largo, cambia la "Alimentación del contexto" a `chained` (envía solo el delta y deja que el servidor
> conserve el historial) en vez de subir ese techo — el techo te cuesta en *cada turno individual*.

### Alimentación del contexto: reenvío completo vs. incremental encadenado

Cada solicitud de completación lleva la **transcript completa** (system prompt + catálogo de herramientas + historial
completo) como `prompt`. ¿Por qué reenviarlo todo? Porque el plugin siempre ha enviado `parent_message_id: null` — es
decir, cada mensaje es una **raíz** de la conversación web sin cadena de padres, así que el servidor recorre el árbol
de mensajes hasta no encontrar nada. Ese comportamiento se midió el 2026-09-12 (envía "recuerda el código ZC-7391-KX"
en una sesión y luego pide el código → "no lo sé").

Un navegador lo hace de otra manera: `nextParentMessageId = history?.parentMessageId ?? finalAssistantMessageId` y
`isFirstMessage = parent_message_id === null` — **solo el primer mensaje de una sesión tiene padre nulo**; a partir de
ahí cada turno envía el id del mensaje anterior como su padre y el servidor conserva el historial.

La pestaña **Contexto** del panel de ajustes puede cambiar a la **alimentación encadenada**: los turnos posteriores
envían solo el delta y fijan `parent_message_id` al `message_id` de la respuesta anterior (leído del primer frame SSE,
`event: ready` → `response_message_id`). Las solicitudes se vuelven mucho más pequeñas y parecen un chat continuo
real. El costo: el protocolo de herramientas solo existe en el primer mensaje de la cadena, así que si el servidor
alguna vez pierde ese contexto temprano el modelo puede dejar de emitir llamadas a herramientas en el formato
acordado.

Por eso `full` sigue siendo el valor por defecto (idéntico a 0.1.61 y anteriores), mientras que `chained` sigue una
política de "guardar cuando es seguro, repliegar ante cualquier duda" — cualquiera de estos casos reinicia la cadena
(prompt completo + `parent=null`; solo cuesta unos pocos tokens):

| Repliega a completo cuando | Por qué |
| --- | --- |
| Sesión nueva / sesión rotada / cuenta cambiada | una cadena pertenece a una sesión concreta |
| Cambió la cabecera fija (system prompt + catálogo de herramientas) | la cabeza de la cadena quedó obsoleta |
| El historial no es un **append estricto** (compactado, reescrito, revertido) | el delta no se puede calcular |
| No hay nada nuevo en este turno / el propio delta excede el presupuesto | no hay nada que valga la pena guardar, o el riesgo compensa |
| El stream anterior falló, fue cancelado, o no llegó ningún `message_id` | puede que el padre ya no exista |

La lógica de decisión es una función pura (`src/context-feed.ts`), cubierta por `tests/check-context-feed.mjs`
(las reglas) y `tests/check-context-chain.mjs` (el cableado y el ciclo de vida, transporte falso + SSE falso).

### Por qué el throttling está activo por defecto y qué valores usar

El cliente web permite solo una generación a la vez por cuenta; las generaciones concurrentes se rechazan, y el
costo real es peor — dos ventanas generando a la vez provocaron una **restricción de una jornada a nivel de cuenta**
en menos de 6 minutos (el login sigue siendo válido, pero se rechaza cualquier solicitud de esa cuenta).

El propio DSH sí llama a la misma cuenta de forma concurrente. Reconstruir el inicio y el fin de 272 llamadas a partir
del log del plugin mostró **16 solapamientos reales**: uno de los lados es la respuesta principal y el otro son solo
8–17 caracteres que tardan 1–3 segundos — esa es la **generación de títulos de sesión** de DSH
(`options.purpose === 'session-title'`). En otras palabras, mientras todavía esperas la respuesta, ya salió otra
solicitud contra la misma cuenta.

Así que ahora el plugin serializa las llamadas (incluidas las de título y compactación) e impone un intervalo mínimo
entre ellas.

| Situación | `minRequestIntervalMs` | `allowConcurrent` |
|---|---|---|
| **Recomendado (por defecto)** | `3000` | `false` |
| Velocidad por encima de la seguridad, solo tareas cortas | `1500` | `false` |
| Ya ha sufrido throttling alguna vez / automatización densa de varios pasos | `8000` | `false` |
| Sin throttling alguno (**no recomendado**) | `0` | `false` |
| Experimental: restaurar la concurrencia nativa | cualquiera | `true` ⚠️ |

> El intervalo se mide desde el momento en que **terminó** la llamada anterior, así que una respuesta larga nunca va
> seguida de una espera inútil extra — solo afecta a las llamadas densas y realmente consecutivas.
>
> **Dos formas de cambiarlo**: ① la tarjeta "Throttling de solicitudes" al final de la página de ajustes
> (interruptor + deslizador + tres preajustes) — surte efecto de inmediato y se persiste;
> ② la configuración de la entrada del plugin — requiere reiniciar DSH.
> Precedencia: **página de ajustes > configuración de la entrada > valor por defecto integrado** (la página de
> ajustes es una acción explícita del usuario, así que un valor de configuración obsoleto nunca la anula). Se guarda en
> `${DSH_HOME:-~/.dsh}/web-login/gate.json`.

### Capa de transporte: la pila de red de Chromium por defecto

Medido en la misma máquina, el mismo día:

| | JA4 | hash de la lista de cifrados | ALPN |
|---|---|---|---|
| Fetch de Node (undici) | `t13d5212h1_…` | — | **h1** |
| Chrome (local, 152) | `t13d1517h2_8daaf6152771_cb7bf5808d99` | `8daaf6152771` | h2 |
| **por defecto: net.fetch (Electron 43)** | `t13d1516h2_8daaf6152771_806a8c22fdea` | **`8daaf6152771`** | h2 |

La huella de Node te delata en la capa de TLS (sin HTTP/2, 3 veces más cifrados, sin GREASE) y nada de eso se puede
arreglar ajustando parámetros. Pasar por el `net.fetch` de Electron usa la pila de red integrada de Chromium — el hash
de la lista de cifrados coincide con Chrome byte a byte — y **sin ninguna dependencia nueva** (sin uTLS, sin
curl-impersonate). La única brecha residual son 16 frente a 17 extensiones (Chromium 150 empaquetado frente al Chrome
152 local, una diferencia de versión normal).

### Limpieza de sesiones: tres rangos en lugar de valores fijos

Una llamada al modelo emite 4 solicitudes (crear sesión → PoW → completación → borrar sesión), y
"crear una sesión temporal, borrarla enseguida, en cada turno" es una de las señales de script más fuertes. Así que
el lado del borrado va por lotes: se vacía una vez que la cola llega a **6–10** sesiones, o tras como máximo
**60–120 s**, lo que ocurra primero — con **una única solicitud de borrado por lotes** siempre que el servidor la
acepta.

Los tres números eran constantes muertas, y una constante tiene una varianza de ~0 — que es en sí misma la señal
estadística más clara (nadie es tan preciso). Ahora cada uno es un **rango** y el valor real se sortea al azar: el
umbral y la espera máxima se vuelven a sortear **en cada vaciado**, y el intervalo entre dos solicitudes de borrado
adyacentes se vuelve a sortear **en cada borrado**. El último existe para que, cuando el servidor rechaza el borrado
por lotes (el código recurre entonces a borrar de uno en uno, de forma permanente), no dispares decenas de solicitudes
de borrado seguidas. Fija el límite superior en 0 para desactivar ese intervalo. Tanto el borrado por lotes como el
de uno en uno están **serializados** — un vaciado que sigue en curso hace que el siguiente se encole en lugar de
entrelazarse.

Cambiable en Ajustes, con una **prueba de un clic y cuota cero** (reproduce huella / streaming / auth).

⚠️ La pila de Chromium **sigue la configuración del proxy del sistema** (Node la ignora por completo). Si tu proxy sigue
apuntando a `127.0.0.1:7897` mientras la VPN está apagada, las solicitudes fallarán — vuelve a `node`.

### Biblioteca de cuentas, registro de llamadas y sonda de login

**Cuando las credenciales mueren, el panel te dice qué hacer.** Una cuenta que falla la sonda queda
marcada como **"necesita volver a iniciar sesión"** y recibe un botón de **"volver a iniciar sesión con esta cuenta"**
en su propia fila. A diferencia de "añadir una cuenta nueva", volver a iniciar sesión por defecto **no borra la
sesión del navegador**: al añadir hay que borrarla (si no, la ventana se abre ya conectada con la cuenta anterior y
volverías a capturar esa), mientras que reparar la *misma* cuenta es lo contrario — conservarla significa que la
ventana puede reutilizarla de inmediato sin contraseña alguna.
**A una cuenta que ya se sabe muerta no se le envían solicitudes.** Una sonda que falla escribe el motivo en el
registro de la cuenta y, desde 0.1.80, el adapter **lee ese registro antes de enviar nada**: si el fallo es de
**autorización** (`Authorization Failed` / `invalid token` / `HTTP 401·403`), devuelve "el estado de inicio de
sesión de esta cuenta no es válido (…), no se envió la solicitud" en lugar de gastar una ronda entera. Antes de eso,
el veredicto de la sonda se usaba **solo para mostrarlo** (bandera roja + log) — un token declarado muerto a las 22:42
seguía usándose a las 22:50 para reintentar la subida de 14 imágenes de una en una.
⚠️ **Los fallos de red (sin conexión, timeouts, 5xx, 429) nunca bloquean** — ahí las credenciales están bien, y
bloquear por ellos dejaría fuera una cuenta sana. Así que si una cuenta está bloqueada pero estás seguro de que
todavía funciona, ejecuta **"verificar todas"** una vez (sonda de solo lectura, cuota cero) para limpiar la bandera.

⚠️ La excepción es una cuenta que **ya está marcada como fallida**: ahí primero se borra la sesión del navegador,
porque esa sesión es precisamente lo que se estropeó — reutilizarla volvería a capturar la misma credencial muerta una
y otra vez (harías clic en "volver a iniciar sesión" tantas veces como quisieras y nunca funcionaría). El registro se
actualiza **en el mismo lugar**, así que la cuenta que estés usando en este momento no cambia.

**La composición de la caducidad de las cookies queda registrada en el momento de la captura** — por cookie, si es de
ámbito de sesión o persistente, y cuándo caduca la más reciente; se muestra como
`5 items · 1 session · 4 persistent · smidV2 399 days left`.
⚠️ Esto **no** es la vigencia de tu login. Medido: la credencial real es el `token` (el token por sí solo funciona;
las solicitudes sin token se rechazan con `40002 Missing Token`), así que la caducidad de las cookies es solo una
**cota superior del lado del navegador**. Los registros antiguos y los tokens pegados a mano no tienen esa
información, y el panel dice "no registrado (se rellenará en tu próximo inicio de sesión)".

- **Biblioteca de cuentas** (`~/.dsh/web-login/accounts/`): conserva varias cuentas web de DeepSeek, cambia con
  un clic, añade una **nota** (la etiqueta por cuenta), elimina, exporta/importa respaldos (ambos abren un **diálogo
  nativo del sistema operativo** para que elijas tú la ubicación y el archivo). El cambio surte efecto en la
  **siguiente** solicitud.
- **Grupos**: crea / renombra / elimina grupos, asigna una cuenta con el desplegable de cada fila, las secciones
  se pliegan (el estado es solo local) y el grupo que contiene la **cuenta actual queda fijado arriba** para que la
  cuenta que usas nunca se hunda. Dentro de un grupo el orden sigue siendo: primero la capturada más recientemente.
  Las definiciones de grupo viven en `~/.dsh/web-login/groups.json` y una cuenta solo guarda un puntero, así que
  **eliminar un grupo nunca elimina cuentas** — las huérfanas vuelven a "Sin agrupar".
  Los grupos afectan **solo a la visualización**: el cambio de cuenta, la reutilización de sesión y la limpieza los
  ignoran.
- **Verificar todas**: una sonda de solo lectura `users/current` por cuenta (**cuota cero**, ejecutada en serie) para
  refrescar el estado de inicio de sesión, completar los nombres de las cuentas y limpiar las marcas de fallo
  recuperadas. No es lo mismo que el botón de "refrescar" por cuenta, que vuelve a leer `/status`.
  **Cambiar de cuenta no pierde tu conversación** — la transcript vive localmente en DSH y cada solicitud reenvía
  todo el historial; la cuenta es solo un pase y la propietaria de la cuota.
- **Registro de llamadas**: JSONL por día (solo metadatos, sin contenido de conversación ni credenciales) que muestra la
  **distribución de los intervalos entre llamadas de chat** (p50/p90/min — el mínimo es lo que revela las ráfagas) y el
  **desglose de fallos** (con throttling / cuenta silenciada / auth / red).
- **Sonda de inicio de sesión**: una comprobación de solo lectura `users/current` 20 s después del arranque y cada
  30 minutos (`probeIntervalMs`, cuota cero, se puede desactivar) para descubrir un login caducado *antes* de que una
  tarea larga falle a medias.
- **Cuenta atrás del silenciamiento**: cuando la cuenta está limitada temporalmente, el panel muestra el tiempo
  restante. Este estado solo se puede conocer a partir de una **generación rechazada** — los endpoints de solo lectura
  siguen devolviendo 200 mientras la cuenta está silenciada, así que la sonda no puede detectarlo.

> ⚠️ **Deliberadamente no hay rotación automática entre cuentas.** El cambio es solo manual.
> Una persona real no cambia de cuenta y sigue enviando a los pocos minutos — esa es una señal de comportamiento de
> máquina muy fuerte, y choca de frente con el trabajo de huella de transporte / ritmo aleatorio / limpieza de sesiones
> que hace este plugin para parecer menos un script. Los providers también vinculan las cuentas (mismo
> dispositivo, misma IP, misma huella, comportamiento similar), y un veredicto de "una persona, muchas cuentas" suele
> tratarse con más dureza que el uso excesivo de una sola cuenta.
> Los respaldos exportados contienen credenciales totalmente usables — nunca los compartas ni los commitees.

**"Iniciar sesión con una cuenta nueva" frente a "Cerrar sesión" — la diferencia importa:**

- **Iniciar sesión con una cuenta nueva (añadir)** borra solo el estado de inicio de sesión del lado del navegador y
  después **añade la cuenta nueva a la biblioteca sin cambiar a ella**. La cuenta que estás usando no se toca; haz clic
  en *Cambiar* en la lista para empezar a usar la nueva. Así es como mantienes varias cuentas en paralelo.
- **Cerrar sesión** **elimina esa cuenta de la biblioteca** — se borran tanto las credenciales locales como el estado
  de inicio de sesión del navegador. No es solo "cerrar sesión". Exporta un respaldo antes si quieres conservarla.

La pestaña **Cuenta** también está dividida en dos subpáginas (**Estado de inicio de sesión** / **Biblioteca de
cuentas**) para que nunca tengas que recorrer las dos mitades a la vez.

**Cómo eligen archivos la exportación y la importación.** *Exportar respaldo…* abre el diálogo nativo de
**Guardar como**, así que la ubicación y el nombre del archivo los eliges tú; *Importar respaldo…* abre el diálogo
nativo de **Abrir**, así que no hay ninguna ruta que escribir (ni que consultar antes). Ambos recurren con elegancia
cuando el entorno no puede mostrar un diálogo nativo: entonces la exportación escribe en el directorio del plugin y
muestra la **ruta completa**, y la importación lee el archivo en la interfaz — la función nunca deja de funcionar en
silencio. La importación prefiere pasarle solo la **ruta del archivo** al host (que es quien lee el archivo), de modo
que el texto plano de las credenciales normalmente no viaja por HTTP.

## Limitaciones conocidas

- **Una ventana de chat por cuenta**: el cliente web limita la generación por cuenta. Ejecutar dos o más ventanas
  contra la misma cuenta activa un **bloqueo temporal del lado del servidor (1 día)** — el login sigue siendo válido,
  pero se rechaza cualquier solicitud de esa cuenta hasta que se levanta. Usa una cuenta por ventana o mueve las
  ventanas sobrantes a otro provider
- **Los nombres visibles de las cuentas son los valores enmascarados del servidor**: la API web solo devuelve formas
  como `192******27` o `lidi*********+mn1@gmail.com`, así que el correo / número de teléfono en crudo nunca llega al
  plugin — **no es posible** mostrar el identificador completo. Desde 0.1.69 ese valor ya no se enmascara por **segunda**
  vez: antes, dos cuentas de Gmail se renderizaban ambas como `lid***@gmail.com` y parecían la misma cuenta
- **La biblioteca de cuentas se refresca sola**: el panel de ajustes la vuelve a leer cada **3 segundos** mientras hay
  un flujo de login en curso (para que una cuenta capturada aparezca por su cuenta — antes de 0.1.67 tenías que
  cerrar y reabrir el panel) y cada **30 segundos** cuando está inactivo (para que el nombre de la cuenta / el límite /
  la marca de fallo que rellena la sonda aparezcan solos). La lista solo se reconstruye cuando su contenido cambió de
  verdad, así que no te va a robar un clic.
- **Sin herramientas nativas**: las llamadas a herramientas se basan en prompts. La deriva la cubren tanto las
  instrucciones como el parser, pero sigue siendo un comportamiento del modelo
- **El catálogo de herramientas tiene un presupuesto**: el plugin intenta emitir todas las definiciones de
  herramientas que DSH le envía (antes de 0.1.33 el presupuesto eran 24k caracteres, lo que descartaba en silencio 26
  de 61 herramientas reales). Si el catálogo sigue sin caber, **se listan los nombres de las herramientas no descritas**
  para que el modelo le pida al usuario sus parámetros en vez de adivinarlos
- **Límite de 60 s por solicitud** (`completion_request_timeout_ms`): el cliente web reanuda los streams mediante
  `sse_auto_resume`; este plugin no implementa la reanudación e informa `max-tokens` cuando un stream termina sin la
  marca `FINISHED`, en lugar de fingir que se completó
- **Imágenes**: se suben por el canal de archivos web (`/api/v0/file/upload_file` → `ref_file_ids`). Si una subida
  falla, el plugin degrada al marcador de texto `[image attached]` **y lo dice al principio de la respuesta**
  ("no se pudieron enviar N imagen(es) al modelo, ...") — antes de 0.1.66 la imagen se descartaba en silencio y el log
  era la única huella. La misma imagen que aparece varias veces en el historial (mensaje del usuario más un resultado
  de herramienta `read_image` incrustado) se deduplica, porque el servidor rechaza los ids duplicados
  (`biz_code 9 / invalid ref file id`) y una sesión rechazada sigue fallando en cada turno posterior. **El nombre del
  archivo de subida debe llevar un sufijo de imagen admitido** (png / jpg / jpeg / webp / gif): el servidor decide el
  tipo a partir del sufijo del nombre de archivo, no del `content-type` del multipart — y el host da a los resultados
  de herramientas tipo `read_image` un `name` que es **un sha256 pelado, sin sufijo**. Desde 0.1.68 `imageUploadName()`
  lo normaliza a `image.<ext>` (0.1.67 y anteriores: toda imagen que volvía de una herramienta era rechazada). **Una
  referencia de imagen rechazada (`code 9 / invalid ref file id`) ahora se autocura**: el plugin descarta esas entradas
  de caché, vuelve a subir y reintenta el turno — y si también se rechaza esa, reenvía **sin ninguna imagen** para que
  la sesión nunca pueda quedarse atrapada en un bucle de fallo en cada turno (0.1.78; el reintento solo ocurre
  cuando todavía no se le ha mostrado nada al usuario, así que no hay salida duplicada). **Un fallo de autorización
  durante la subida aborta las imágenes restantes** (ese mismo token también sería rechazado para ellas, así que
  reintentarlas es pura pérdida) y el aviso indica cuántas nunca se intentaron — 0.1.80; solo `AUTH` corta en seco, un
  5xx suelto todavía deja que el resto lo intenten. **Desde 0.1.83 los turnos posteriores de una alimentación encadenada
  ya no vuelven a referenciar las imágenes anteriores**: cuando el servidor recorre hacia atrás la cadena de
  `parentMessageId`, los adjuntos de esos mensajes ya están en su contexto (medido: dos imágenes con maquetaciones
  distintas, ninguna transporteada en el turno 2, ambas respondidas 4/4) — así que el antiguo "reenviar las 24 más
  recientes en cada turno" era redundancia pura, y hacía que la UI web mostrara el mismo lote bajo cada mensaje nuevo.
  Las referencias ahora solo se envían en un **reenvío completo** (sesión nueva / cambio de cuenta / cambio del
  system prompt) o cuando el turno lleva una imagen **pegada de nuevo**
- **El renderizador de DSH trata un solo `$` como matemáticas en línea (no es culpa de este plugin)**: el markdown del
  frontend de DSH tiene `singleDollarTextMath` activado, así que cualquier texto que contenga `$` se renderiza como
  matemáticas — **el `$` desaparece, `-` se convierte en `−` (U+2212), `|` se convierte en `∣` (U+2223), las letras se
  parten de una en una mientras que las series de dígitos como `256` se mantienen juntas**. Los comandos de PowerShell /
  bash son los más afectados y parece mucho que "el modelo produjo basura". Regla práctica: **si el texto original se
  puede reconstruir literalmente, no es degradación del modelo** (la degradación pierde información; un fallo de
  codificación o de renderizado solo la recodifica). Solución: envuelve los comandos en bloques de código delimitados
  o en backticks — las construcciones de código no pasan por la extensión de matemáticas.
- **Una respuesta que "se corta a la mitad"** tiene dos causas y desde 0.1.70 ambas son visibles en lugar de silenciosas:
  (a) el modelo produjo **solo razonamiento** — sin texto, sin llamada a herramienta — que el adapter antes informaba
  como un `stop` normal, así que el turno simplemente terminaba (ahora informa un `EMPTY_RESPONSE` reintentable y DSH
  reenvía automáticamente); o (b) se disparó la protección contra el eco de la transcript y **descartó todo desde la
  línea coincidente hasta el final de la respuesta**. La protección solía dispararse con un *único* `[Tool Result for
  …]` en línea — que es exactamente cómo un modelo cita el resultado de una herramienta como evidencia — así que podía
  tragarse el resto de una respuesta perfectamente buena. Ahora los marcadores en línea se dividen en **fuertes**
  (marcadores de truncado del prompt como `truncated]` / `[N chars omitted]`; se descartan igual de inmediato) y
  **débiles** (`[Tool Result` / `[status:` / `[System]`; se retienen y se liberan como prosa normal salvo que
  aparezcan marcadores de eco en las dos líneas siguientes). Cuando de verdad se descarta contenido, obtienes una línea
  explícita al final de la respuesta. **Limitación**: una cita que queda sola al *inicio* de una línea es idéntica byte
  a byte a un eco real y todavía se descarta — pero verás el aviso. Para evitarlo del todo, dile al modelo que no
  pegue la salida cruda de las herramientas.
- Los bloques de razonamiento no se reproducen en el historial (ahorro de tokens)
- `temperature` / `stop` / `max_tokens` no tienen equivalente web y se ignoran; el uso se estima
- Aplican los límites de cuota de la capa gratuita; el `429` trae `providerRetryAfterMs` para la política de reintentos
  de DSH

## Pruebas

```bash
node tests/logic-test.mjs            # 111 assertions across 8 files
node tests/probe-live.mjs            # raw SSE event stream + timings (--big=N for long prompts)
node tests/probe-xml-live.mjs        # XML-marker scenario against the live model
node tests/probe-vision.mjs          # image channel (generates a red/blue PNG, uploads it, asks)
node tests/probe-batch-live.mjs     # live repro of incident #4 (deep thinking + a batch of 3 commands with $env:/Windows paths)
node tools/changelog-section.mjs 0.1.3  # print one CHANGELOG section (reused by the release workflow)
node tests/check-bundle.mjs          # verify every fix made it into lib/
node tests/check-image-refs.mjs     # image reference assembly (dedup + "the image was dropped" notice)
node tests/check-image-chain-send.mjs # chained feed sends only images the server has not seen (a newly pasted one must still go)
node tests/probe-upload-name.mjs    # live A/B: how the filename suffix affects upload (needs a logged-in account)
node tests/check-account-sync.mjs   # account library auto-sync (cadence + change signature)
node tests/check-account-groups.mjs # account groups (storage tolerance / CRUD / section ordering)
node tests/check-accounts-view.mjs  # /accounts sections must carry renderable views (title must not fall back to the id)
node tests/check-login-fresh.mjs    # optional login-state wipe before sign-in (profile + partition, idempotent)
```

Dos aserciones están fijadas a partir de un incidente real: una llamada a herramienta que contenía una ruta de
Windows sin escapar dejó de parsearse una vez y se filtró en la respuesta como texto. Ahora debe parsearse, con la
ruta restaurada literalmente.

CI (`.github/workflows/ci.yml`) ejecuta ambos comandos en cada push a `main` y en cada PR; hacer push de un tag `v*`
hace que `.github/workflows/release.yml` cree el GitHub Release y adjunte el tarball, usando el token del repositorio
(así que un mantenedor nunca necesita un token personal).

Otro incidente real: el modelo omitía la llave de cierre de cada objeto de llamada en un lote de tres, así que todo el
bloque `{"tool_calls":[…]}` se filtró en la respuesta. El filtro ahora cierra esas llaves de forma estructural — pero
solo cuando el propio array está cerrado (un stream truncado nunca debe repararse en un comando a medias) — y un bloque
de protocolo no parseable ya nunca se emite como texto de respuesta: si no hay otro texto en el paso informa un
`EMPTY_RESPONSE` reintentable; en caso contrario, adjunta un aviso de una línea y registra el bloque en crudo.

## Sobre "a tu plugin le baneó la cuenta"

Esta atribución aparece de vez en cuando. Antes de culpar al plugin, compara los **tamaños** de lo que realmente entra
en tu contexto.

**Lo que aporta este plugin**

| Fuente | Tamaño | Lo decide |
|---|---|---|
| Instrucciones del protocolo de herramientas (texto escrito por este plugin) | **3.045 caracteres ≈ 950 tokens** | este plugin; sin cambios desde hace muchas versiones |
| Catálogo de herramientas (renderizado por este plugin; el contenido viene de las herramientas que DSH entrega) | desde 0.6.2 las herramientas de cola larga se colapsan en una línea — medido **-50 %** en igualdad de condiciones | **cuántos plugins de herramientas instalaste** |
| Lo anterior + la cabecera del sistema, en una instalación con 61 herramientas | ~64k caracteres ≈ 16k tokens | el grueso es el catálogo de herramientas, no el protocolo |

Así que la parte que se puede culpar con justicia a este plugin son **esos 3.000 caracteres**.

**Lo que realmente infla el contexto**

- **Servidores MCP** — cada uno mete todo el esquema de sus herramientas en el contexto, en **cada turno**
- **Skills** — cuanto más instalas, más grueso es el system prompt
- **Prompts de jailbreak / "que rompen la armadura"** — de rutina decenas de miles de tokens, y se quedan en el contexto
- **Archivos de inyección global** — `~/.dsh/prompt-inject.md` (41 KB en nuestra máquina) + `~/.dsh/AGENTS.md` (7 KB),
  enviados **completos, en cada turno** ≈ 49 KB ≈ 12k tokens, es decir, **16×** el texto del protocolo de este plugin

Un contexto más grande significa solicitudes más pesadas por turno, lo que hace más probable que se activen las
heurísticas de volumen/densidad. **Esa parte no tiene nada que ver con este plugin, y este plugin no puede
controlarla.**

**Experiencia propia del mantenedor (referencia, no garantía)**

Cinco días consecutivos de uso diario (incluidas sesiones cargadas de llamadas a herramientas) **sin ningún baneo**; de
178 solicitudes en un día, 6 toparon con el throttling de "demasiado frecuente" del endpoint web y todas se recuperaron tras
un backoff. La distinción importa: **el throttling es algo rutinario y se recupera; un baneo es otra cosa.**

**Si sospechas que te tocó, revisa en este orden**

1. Cuenta tus servidores MCP y tus skills — cada línea es visible en `~/.dsh/profiles/desktop/cordis.patch.yml`
2. `wc -c ~/.dsh/prompt-inject.md ~/.dsh/AGENTS.md` — mira cómo de grandes son esos dos archivos
3. Abre la pestaña "Uso de tokens" y mira la entrada por turno (nuestra mediana ronda los 100k tokens; el catálogo de
   herramientas es una porción pequeña)
4. Desactiva los servidores MCP / las líneas de plugin que no uses (`- id: xxx` + `disabled: true`, surte efecto tras
   reiniciar)

Todo lo que este plugin puede hacer frente al riesgo (regular la densidad de las solicitudes, serializar las llamadas a
herramientas, limpiar las sesiones, adelgazar el catálogo de herramientas) está documentado en las secciones anteriores.
**El resto tiene que venir de tu propio contexto.**

## Aviso legal

> ⚠️ **No oficial.** Sin afiliación, respaldo ni patrocinio por parte de DeepSeek. "DeepSeek" es una marca registrada de
> su propietario.
>
> ⚠️ **Úsalo a tu propio riesgo.** Este plugin habla con un **endpoint web privado** (no con la API oficial). Eso puede
> violar los términos del servicio y puede hacer que tu cuenta quede limitada por cuota o baneada. Evalúalo tú mismo;
> está pensado solo para aprendizaje, investigación y uso personal.
>
> ⚠️ **Sin credenciales en este repositorio.** La sesión web se captura localmente y se guarda en `~/.dsh/web-login/`.
>
> ⚠️ **Se entrega tal cual**, sin garantía de ningún tipo (Apache-2.0 §7). Los endpoints pueden cambiar en cualquier
> momento.

## Agradecimientos

La implementación es trabajo original, pero el comportamiento de los endpoints web (la convención de PoW/WASM, el
stream de parches SSE, la subida de archivos con `ref_file_ids`, las variantes de marcadores de herramientas DSML/XML)
se apoyó en y se verificó contra estos proyectos públicos. **Aquí no se incluye nada de su código fuente.**

- [LLM-Red-Team/deepseek-free-api](https://github.com/LLM-Red-Team/deepseek-free-api)
- [Fly143/deepseek-free-api](https://github.com/Fly143/deepseek-free-api)
- [ForgetMeAI/FreeDeepseekAPI](https://github.com/ForgetMeAI/FreeDeepseekAPI)

## Licencia

[Apache License 2.0](LICENSE) — incluye una concesión de patentes y una cláusula de retaliación de patentes; **no**
concede derechos de marca registrada (§6). Consulta [NOTICE](NOTICE).

## Comunidad

Preguntas, novedades y charla general — únete al grupo de QQ (chino):

<p align="center">
  <img src="docs/assets/qq-group.jpg" alt="Código QR del grupo QQ" width="300">
  <br>
  <sub>Grupo QQ: <strong>1124773537</strong></sub>
</p>
