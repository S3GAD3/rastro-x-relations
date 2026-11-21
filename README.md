# RASTRO X-RELATIONS 1.2.0

Extensión local Manifest V3 para analizar relaciones observadas en X. Herramienta hermana de RASTRO IG-RELATIONS de S3GAD3. Grafo, vistas por objetivo, notas, matriz de coincidencias y exportación.

## Ampliar una investigación desde el grafo
Selecciona un nodo y elige **Capturar seguidores**, **Capturar seguidos** o **Capturar ambas listas**. La extensión abre la lista en otra pestaña y mantiene el grafo abierto. Pulsa **Iniciar captura**, desplaza la lista y pulsa **Finalizar**. Si elegiste ambas, pulsa **Continuar con seguidos** y repite el proceso. **Volver al grafo del caso** reúne los vínculos bajo el mismo objetivo. El menú **Exportar → Exportar caso completo** incluye todos los objetivos incluso cuando hay filtros activos. Para incluir una imagen de la vista actual, elige **Exportar vista del grafo**.

En el popup, **Eliminar caso actual…** permite empezar de cero. La extensión mantiene un caso activo por instalación. Los ZIP o JSON ya descargados se administran como archivos en el equipo.

## Captura de tarjetas en la versión 1.2.0
La extensión recoge filas mientras X actualiza la lista y mantiene una cola mientras termina cada escritura. Reconoce tarjetas con nombre y usuario en la misma línea y variantes de la lista sin región etiquetada. Una cuenta repetida cuenta una vez por objetivo y lista. **Capturar visibles** permite repasar lo que X tiene cargado. La cobertura sigue dependiendo de la interfaz que X entregue a la sesión.

## Instalación
Descomprime el ZIP en una carpeta permanente. Abre chrome://extensions en Chrome o edge://extensions en Edge. Activa el modo de desarrollador y pulsa **Cargar descomprimida** o **Cargar extensión sin empaquetar**. Elige la carpeta que contiene manifest.json. Fija la extensión en la barra del navegador.

## Primera investigación
1. Entra en la ficha de X del primer objetivo con una sesión de trabajo. Abre el icono de RASTRO para introducir la referencia y los datos del caso. Pulsa **Guardar ficha del perfil**. Se guardan los campos disponibles, la fecha y la URL. En **Tabla · Exportar → Ficha de X** podrás consultar nombre, biografía, ubicación declarada, web y fecha de alta mostrada.
2. Abre **Ver seguidores** desde el panel del perfil. La ruta debe terminar en /followers. En la lista, pulsa **Iniciar captura**. Desplázate poco a poco y observa cómo aumenta el contador. Con la captura continua desactivada, pulsa **Capturar visibles** tras cada desplazamiento. Pulsa **Finalizar** antes de salir.
3. Repite en **Ver seguidos** (/following) y después en los demás perfiles del mismo caso. Se deduplica cada lista sin distinguir mayúsculas. Continuar una captura acumula observaciones. Para obtener una instantánea separada, exporta antes el caso y comienza otro.
4. Abre **Grafo de relaciones**. Centra la vista en un objetivo y elige recíprocos, comunes o todas sus relaciones. Selecciona un nodo para examinarlo, etiquetarlo o anotar una observación. La flecha va desde quien sigue hacia la cuenta seguida.
5. En **Tabla · Exportar**, el Excel del caso incluye ambas listas por objetivo, una matriz de comunes y una hoja Relaciones con fecha UTC y URL de la lista. En el grafo se puede exportar la imagen PNG. El paquete ZIP del caso completo reúne el libro, informe HTML imprimible, CSV, GEXF, GraphML, caso JSON y SHA256SUMS.txt. Las exportaciones de vista aplican los filtros indicados en el menú.
6. Exporta el caso completo antes de empezar otro. El botón «Eliminar caso actual» borra también la referencia y el registro tras confirmar. Para expedientes estrictamente separados, utiliza perfiles de navegador distintos.

## Interpretación
Una fila en Seguidores de A documenta que la cuenta observada sigue a A. Una fila en Seguidos de A documenta el sentido inverso. «Recíproco» requiere ambos sentidos observados. En la matriz, un tercero puede relacionarse con cada objetivo en sentidos diferentes. Un seguimiento compartido por sí solo no acredita contacto, coordinación ni identidad común.

La herramienta trabaja con la parte de la lista que X carga en tu sesión. Al finalizar se cierra la captura manual. La cobertura porcentual solo se calcula cuando se obtuvo una cifra interpretable como entera en la ficha. Recuentos abreviados, listas restringidas, cambios de interfaz o un desplazamiento rápido pueden dejar resultados parciales. Las fechas corresponden a la observación, no al inicio del seguimiento. Las cuentas se concilian por @usuario, que puede cambiar o reasignarse.

## Diagnóstico
Si el contador no sube, comprueba que ves tarjetas en la lista ordinaria de seguidores o seguidos. Las pestañas «Seguidores verificados» y «Seguidores que conoces» quedan fuera del análisis. Revisa **Ajustes y atajos → Diagnóstico de la pestaña** para ver la ruta, el número de tarjetas y las identidades reconocidas. Tras actualizar la extensión, recarga la pestaña de X. Si X pide iniciar sesión o restringe la lista, la herramienta solo dispone de lo que muestre esa sesión.

## Datos y permisos
Los datos se conservan en el navegador. La extensión se ejecuta en x.com y twitter.com. La preservación opcional de fotos descarga imágenes de pbs.twimg.com. No necesita claves API. Las huellas del paquete permiten verificar los ficheros exportados. El JSON sirve para trasladar datos a otra instalación; conserva el ZIP original con su registro y sus huellas. El informe HTML puede imprimirse a PDF desde el navegador.

Creado por S3GAD3 · Licencia MIT
