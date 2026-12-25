# RASTRO X-RELATIONS 1.3.0

Extensión local Manifest V3 para analizar relaciones observadas en X. Herramienta hermana de RASTRO IG-RELATIONS de S3GAD3. Grafo, vistas por objetivo, notas, matriz de coincidencias y exportación.

## Ampliar una investigación desde el grafo
Selecciona un nodo y elige **Capturar seguidores**, **Capturar seguidos** o **Capturar ambas listas**. La extensión abre la lista en otra pestaña y mantiene el grafo abierto. Pulsa **Iniciar captura**, desplaza la lista y pulsa **Finalizar**. Si elegiste ambas, pulsa **Continuar con seguidos** y repite el proceso. **Volver al grafo del caso** reúne los vínculos bajo el mismo objetivo. El menú **Exportar → Exportar caso completo** incluye todos los objetivos incluso cuando hay filtros activos. Para incluir una imagen de la vista actual, elige **Exportar vista del grafo**.

En el popup, **Eliminar caso actual…** permite empezar de cero. La extensión mantiene un caso activo por instalación. Los ZIP o JSON ya descargados se administran como archivos en el equipo.

## Ampliar desde API (versión 1.3.0)
X a veces entrega en la web solo una parte de los seguidores o seguidos, aunque el contador indique más. Desplazarse más no recupera esas cuentas. La versión 1.3.0 permite completar una lista con un proveedor que entrega listas paginadas e incorporarla al mismo caso, grafo y matriz de coincidencias. La captura web previa se conserva.

### Flujo de uso
1. Abre **Ampliar desde API**. Está en el panel del perfil en X, en el panel de un nodo del grafo (o clic derecho → «Ampliar desde API…») y en el botón **API…** de la ficha del objetivo en la Tabla.
2. Comprueba el @usuario y elige **Seguidores**, **Seguidos** o **Ambas listas**. El primer proveedor disponible es TwitterAPI.io.
3. Antes de empezar, fija el **máximo de páginas** y el **máximo de cuentas** por lista. La ventana muestra cuántas cuentas y peticiones puede consumir como máximo y la tarifa publicada por el proveedor. La consulta se detiene al alcanzar cualquiera de los dos límites. La última página puede rebasar el límite de cuentas en menos de una página.
4. Pega tu clave del proveedor. Sin **Recordar en este navegador**, la clave se olvida al cerrar el navegador.
5. Lee el aviso: indica qué proveedor y qué dominio recibirán el @usuario consultado. Pulsa **Iniciar · enviar @usuario a TwitterAPI.io**. La primera vez el navegador pide permiso para acceder a api.twitterapi.io.
6. Sigue el avance de cada lista: páginas, cuentas devueltas, nuevas, repetidas, esperas por HTTP 429 y motivo de fin o pausa. **Pausar** guarda la página en curso y se detiene. Para reanudar, vuelve a pulsar el botón y la consulta continúa desde el último cursor guardado. Al reanudar puedes ampliar los límites. Puedes cerrar la ventana: la consulta sigue en segundo plano y el grafo y la Tabla se actualizan solos.

### Cómo se guardan los datos
- Las peticiones las hace el service worker de la extensión. No hay servidor propio.
- Cada página recibida se guarda junto con su cursor de continuación en una sola escritura. Si la consulta se interrumpe por un cierre del navegador o un reinicio del service worker, se reanuda desde el último cursor guardado. Una página repetida no duplica cuentas.
- Si el proveedor devuelve un cursor ya usado, la consulta se detiene sin volver a pedirlo. Ante un HTTP 429 se respeta la cabecera Retry-After; si no viene, se espera con retroceso exponencial y aumenta el intervalo entre peticiones. Los errores 400, 401, 402 y 403 y las respuestas con status=error detienen la consulta y muestran el motivo.
- La clave no se guarda en el almacenamiento del caso y no llega al script que se ejecuta en X. Tampoco aparece en el registro ni en las exportaciones. Se guarda en el almacenamiento de sesión de la extensión. Solo si eliges recordarla, se guarda también en una base IndexedDB del propio origen de la extensión. **Olvidar clave** la elimina.
- El caso sigue en chrome.storage.local, con bloques por lista. Las listas ampliadas usan claves propias por proveedor (objetivo|lista|proveedor). Los casos y los JSON de versiones anteriores se abren sin migración.

### Conciliación de cuentas
- Las cuentas se concilian por el ID numérico de X cuando está disponible. El ID se trata siempre como texto. Si un ID llega como número con pérdida de precisión, se descarta y la ventana lo cuenta. Los ID en notación científica de un CSV también se descartan.
- El @usuario es una referencia provisional. Las capturas antiguas sin ID se unen a la cuenta con el mismo @usuario.
- Si el mismo @usuario aparece con dos ID distintos, no se fusionan. Aparecen como dos nodos marcados y en la sección «Identidades no fusionadas» del informe.

### Lectura de la cobertura
Por objetivo y lista se muestran por separado estas cifras: **Observadas en X**, **Devueltas por la API**, **Importadas CSV**, **Añadidas al caso** (cuentas que no se habían visto en la web) y **Total declarado por X**, si se guardó la ficha. Los estados posibles son «Listado del proveedor agotado», «Captura parcial», «Consulta API en curso» y «Cobertura indeterminada» (sin total declarado). Agotar el cursor solo indica que el proveedor no entregó más páginas. No demuestra que se hayan obtenido todas las relaciones del perfil.

### Grafo, matriz e informes
- Cada relación dirigida se dibuja con una sola flecha. Si se obtuvo en la web y en la API, se conservan ambas observaciones con su fuente, su fecha UTC y su lista de origen. Pueden consultarse en el panel del nodo y en la hoja «Relaciones» del Excel.
- **Filtros → Fuente de la relación** oculta relaciones según su origen (Web X, API o CSV). Las categorías, los recíprocos y los comunes se siguen calculando con el caso completo.
- El Excel incluye la hoja «Cobertura y procedencia» y las columnas Fuente, Proveedor, ID X y Página API. El CSV de aristas, el GEXF y el GraphML llevan las fuentes de cada sentido. El informe HTML incluye la sección «Cobertura por fuente y procedencia». El JSON del caso conserva fuente, proveedor e ID, pero no los cursores ni la clave.

### Importar lista CSV
**Tabla · Exportar → Importar lista CSV…** incorpora una lista obtenida de otro proveedor. La vista previa confirma el objetivo y el sentido de la relación: en seguidores la flecha va de la cuenta al objetivo y en seguidos va del objetivo a la cuenta. También permite elegir las columnas de ID, @usuario y nombre. Detecta el separador y avisa de las filas sin @usuario y de los ID dañados por Excel. Usa la misma lógica de incorporación que el conector, así que importar dos veces el mismo archivo no duplica cuentas. Cada importación queda registrada con su SHA-256.

### Añadir otro proveedor
Los proveedores se declaran en lib/apisync.js (PROVIDERS) con su dominio, la petición, la lectura de la respuesta y los mensajes de error. SocialData está preparado como plantilla desactivada. Para habilitarlo, verifica su documentación vigente, completa request y parse y añade su dominio a optional_host_permissions en manifest.json.

## Captura de tarjetas en la versión 1.2.0
La extensión recoge filas mientras X actualiza la lista y mantiene una cola mientras termina cada escritura. Reconoce tarjetas con nombre y usuario en la misma línea y variantes de la lista sin región etiquetada. Una cuenta repetida cuenta una vez por objetivo y lista. **Capturar visibles** permite repasar lo que X tiene cargado. La cobertura sigue dependiendo de la interfaz que X entregue a la sesión.

## Instalación
Descarga RASTRO-X-RELATIONS-v1.3.0.zip desde [Releases](https://github.com/S3GAD3/rastro-x-relations/releases) o pulsa **Code → Download ZIP**. Descomprime el ZIP en una carpeta permanente. Abre chrome://extensions en Chrome o edge://extensions en Edge. Activa el modo de desarrollador y pulsa **Cargar descomprimida** o **Cargar extensión sin empaquetar**. Elige la carpeta que contiene manifest.json. Fija la extensión en la barra del navegador.

**Actualizar.** Exporta antes el trabajo pendiente. Descarga el ZIP nuevo desde [Releases](https://github.com/S3GAD3/rastro-x-relations/releases), sustituye el contenido de la misma carpeta por los archivos nuevos y pulsa **Recargar** (↻) en la tarjeta de la extensión, en `chrome://extensions` o `edge://extensions`. Si cargas la versión nueva desde otra carpeta, el navegador la trata como una extensión distinta y no verá los datos guardados por la anterior.

**Desinstalar.** En `chrome://extensions` o `edge://extensions`, pulsa **Quitar** en la tarjeta de la extensión. Al quitarla se borran también los datos que guarda en el navegador, así que exporta antes lo que necesites conservar.


## Primera investigación
1. Entra en la ficha de X del primer objetivo con una sesión de trabajo. Abre el icono de RASTRO para introducir la referencia y los datos del caso. Pulsa **Guardar ficha del perfil**. Se guardan los campos disponibles, la fecha y la URL. En **Tabla · Exportar → Ficha de X** podrás consultar nombre, biografía, ubicación declarada, web y fecha de alta mostrada.
2. Abre **Ver seguidores** desde el panel del perfil. La ruta debe terminar en /followers. En la lista, pulsa **Iniciar captura**. Desplázate poco a poco y observa cómo aumenta el contador. Con la captura continua desactivada, pulsa **Capturar visibles** tras cada desplazamiento. Pulsa **Finalizar** antes de salir.
3. Repite en **Ver seguidos** (/following) y después en los demás perfiles del mismo caso. Se deduplica cada lista sin distinguir mayúsculas. Continuar una captura acumula observaciones. Para obtener una instantánea separada, exporta antes el caso y comienza otro.
4. Abre **Grafo de relaciones**. Centra la vista en un objetivo y elige recíprocos, comunes o todas sus relaciones. Selecciona un nodo para examinarlo, etiquetarlo o anotar una observación. La flecha va desde quien sigue hacia la cuenta seguida.
5. En **Tabla · Exportar**, el Excel del caso incluye ambas listas por objetivo, una matriz de comunes y una hoja Relaciones con fecha UTC y URL de la lista. En el grafo se puede exportar la imagen PNG. El paquete ZIP del caso completo reúne el libro, informe HTML imprimible, CSV, GEXF, GraphML, caso JSON y SHA256SUMS.txt. Las exportaciones de vista aplican los filtros indicados en el menú.
6. Exporta el caso completo antes de empezar otro. El botón «Eliminar caso actual» borra también la referencia y el registro tras confirmar. Para expedientes estrictamente separados, utiliza perfiles de navegador distintos.

## Interpretación
Una fila en Seguidores de A documenta que la cuenta observada sigue a A. Una fila en Seguidos de A documenta el sentido inverso. «Recíproco» requiere ambos sentidos observados. En la matriz, un tercero puede relacionarse con cada objetivo en sentidos diferentes. Un seguimiento compartido por sí solo no acredita contacto, coordinación ni identidad común.

La herramienta trabaja con la parte de la lista que X carga en tu sesión. Al finalizar se cierra la captura manual. La cobertura porcentual solo se calcula cuando se obtuvo una cifra interpretable como entera en la ficha. Recuentos abreviados, listas restringidas, cambios de interfaz o un desplazamiento rápido pueden dejar resultados parciales. Las fechas corresponden a la observación, no al inicio del seguimiento. La captura web solo dispone del @usuario, que puede cambiar o reasignarse. Cuando una lista ampliada aporta el ID numérico de X, la conciliación se hace por ese ID.

## Diagnóstico
Si el contador no sube, comprueba que ves tarjetas en la lista ordinaria de seguidores o seguidos. Las pestañas «Seguidores verificados» y «Seguidores que conoces» quedan fuera del análisis. Revisa **Ajustes y atajos → Diagnóstico de la pestaña** para ver la ruta, el número de tarjetas y las identidades reconocidas. Tras actualizar la extensión, recarga la pestaña de X. Si X pide iniciar sesión o restringe la lista, la herramienta solo dispone de lo que muestre esa sesión.

## Datos y permisos
Los datos se conservan en el navegador (`storage`, con `unlimitedStorage` para listas grandes). La extensión se ejecuta en x.com y twitter.com: usa `scripting` para leer las listas de seguidores y seguidos que la página muestra, y `alarms` para reanudar las descargas de «Ampliar desde API» cuando el proveedor impone una pausa. La preservación opcional de fotos descarga imágenes de pbs.twimg.com. La captura web no necesita claves. «Ampliar desde API» es opcional: requiere tu clave del proveedor y el permiso para su dominio, que el navegador solicita la primera vez que se usa. Puedes retirar ese permiso en la página de detalles de la extensión. Las huellas del paquete permiten verificar los ficheros exportados. El JSON sirve para trasladar datos a otra instalación; conserva el ZIP original con su registro y sus huellas. El informe HTML puede imprimirse a PDF desde el navegador.

## Cambios de la versión 1.3.0
- Nueva acción **Ampliar desde API** (TwitterAPI.io) para seguidores, seguidos o ambas listas, con límites previos, avance, pausa, reanudación desde el último cursor y motivo de fin.
- Conciliación por ID numérico de X, sin fusionar cuentas con ID incompatibles. Las capturas antiguas sin ID se unen por @usuario.
- Cada relación conserva sus observaciones web, API y CSV con fuente, fecha UTC y lista de origen. Nuevo filtro por fuente en el grafo.
- Cobertura por fuente en la ventana API, la Tabla, el Excel y el informe HTML.
- **Importar lista CSV** con vista previa de objetivo, sentido y columnas.
- Nuevos permisos: `alarms`, para reanudar consultas, y el permiso opcional para `api.twitterapi.io`, que solo se pide al usar la API.
- Para actualizar desde la 1.2.0, exporta antes el caso completo, sustituye los ficheros de la carpeta de la extensión por los de esta versión, pulsa **Recargar** en la página de extensiones y recarga las pestañas de X. El caso guardado se conserva y los JSON anteriores se importan sin cambios.

## Pruebas
- `node tests/run-tests.js` ejecuta el service worker real y lib/core.js en Node, con un chrome simulado, un proveedor simulado y perfiles ficticios. Cubre listas de varias páginas, la misma cuenta en web y API, una captura antigua sin ID, un cursor repetido, HTTP 429 con Retry-After, la pausa y la reanudación (también tras reiniciar el service worker), los límites, los errores del proveedor, los ID incompatibles y la importación CSV repetida. También comprueba el sentido de las flechas en el grafo, la matriz, GEXF, GraphML y el informe, y que la clave no salga del service worker.
- `node tests/browser-smoke.js "<ruta de msedge.exe>" "<carpeta>"` carga la extensión en Edge sin interfaz y siembra un caso ficticio. Abre Grafo, Tabla, Ampliar desde API e informe, recoge los errores de JavaScript y guarda capturas. No contacta con ningún proveedor. Chrome de marca ya no admite --load-extension; usa Edge o Chromium.
- La carpeta tests no forma parte de la extensión en uso y el navegador la ignora.

Creado por S3GAD3 · Licencia MIT
