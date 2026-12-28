# AIPOCH Open-Science v1.4.8

## ✨ Aspectos destacados

- **Las respuestas de IA se leen en voz alta.** Pulse **Leer en voz alta** en cualquier respuesta del asistente ya completada para escucharla a través de su servicio de voz configurado —Kokoro local o un proveedor externo—, con una voz para respuestas de IA dedicada e independiente de la voz para el film de investigación, controles de detener y reintentar, y el estado de reproducción en el botón. (#5192)
- **La voz de las respuestas que empieza al instante.** El audio de respuestas de Bailian y Volcengine transmite fragmentos PCM y empieza a reproducirse en cuanto llega el primer fragmento, y una pequeña caché en memoria (hasta tres respuestas, 16 MiB, diez minutos) repite las respuestas recientes sin una nueva solicitud de síntesis. (#5250, #5233)
- **Previsualice los adjuntos del paquete antes de exportar.** El borrador de exportación abre los adjuntos guardados y los recién subidos —incluidos los archivos en carpetas anidadas y los recursos dentro de archivos ZIP— en un cuadro de previsualización de solo lectura, sin cerrar el borrador ni revelar rutas del sistema de archivos. (#5202)
- **Presentaciones que llevan sus propios recursos.** Una presentación de paquete exportada puede conservar su propia carpeta de recursos en el índice de adjuntos v1, los paquetes antiguos con presentaciones duplicadas se normalizan al volver a exportar, y las imágenes de la presentación se cargan bajo demanda al entrar en la vista —los antiguos límites de 32 imágenes y 64 MiB han desaparecido. (#5157, #5175)
- **Coincidencias de búsqueda resaltadas en las previsualizaciones de literatura.** Los términos coincidentes destacan en el título, el resumen y las notas de los resultados de literatura, de modo que ve de un vistazo por qué coincide un artículo —sin análisis adicional de PDF ni solicitudes de red. (#5257)
- **Lectura de PDF centrada.** Con el cuerpo del PDF enfocado, `Cmd` + `+` / `Cmd` + `-` en macOS o `Ctrl` + `+` / `Ctrl` + `-` en Windows y Linux ahora hacen zoom solo en la previsualización de PDF activa, dejando la lista de documentos y la barra de herramientas en su escala. LaTeX también sobrevive en las previsualizaciones Markdown del agente, incluidos los delimitadores de corchetes `\( … \)` y `\[ … \]`. (#5220, #5214, #5244)

## ⚠️ Alcance y seguridad

- **Leer una respuesta en voz alta envía esa respuesta a su servicio de voz.** El servicio configurado —local o externo— recibe el texto de la respuesta bajo la misma política que la narración del film de investigación: solo HTTPS (se permite HTTP de bucle local), redirecciones rechazadas, y es posible que se apliquen cargos del proveedor. El audio sintetizado reside solo en la memoria del escritorio durante unos minutos y nunca se escribe en disco. Consulte [limitaciones conocidas](https://github.com/aipoch/open-science/blob/v1.4.8/docs/known-limitations.md#research-films-present-a-recorded-session) y [receptores de datos](https://github.com/aipoch/open-science/blob/v1.4.8/docs/security.md#data-recipients). (#5192, #5250)
- **Las previsualizaciones de adjuntos de exportación son de solo lectura y están aisladas.** Previsualizar un adjunto comprueba su resumen digital y lo abre en el cuadro de previsualización compartido sin acceso al chat ni al sistema de archivos; descartar o abortar una transferencia provisional revoca el acceso y limpia los miembros extraídos. (#5202)
- **Los diagnósticos de arranque de Codex se mantienen acotados.** Cuando falla un inicio de Codex, el escritorio registra la presencia de proxy, los indicadores de omisión de bucle local, los resultados de inicialización autenticada y códigos de red acotados —los mensajes de transporte sin procesar, las URL, las cabeceras y el contenido de las solicitudes jamás se registran. (#5258)

## 🚀 Nuevas funciones

- **Leer en voz alta las respuestas de IA completadas** en las acciones del mensaje del espacio de trabajo: Markdown y código se limpian, se segmentan, se sintetizan con la voz para respuestas de IA resuelta y se reproducen en orden, con estado en directo en el botón. (#5192)
- Los ajustes de voz exponen ahora tres voces independientes —**Voz predeterminada**, **Voz para respuestas de IA** y **Voz para el film de investigación**—, de modo que la narración de respuestas puede usar su propia voz configurada sin tocar la narración del film. (#5192)
- **Audio de respuestas en streaming para Bailian y Volcengine**: los fragmentos PCM (24 kHz, mono de 16 bits) se validan y reproducen de forma incremental, reduciendo la espera antes de que una respuesta empiece a hablar; la API de audio completo que usa la narración del film de investigación no cambia. (#5250)
- Una **caché de voz de respuestas en memoria** evita la síntesis repetida para respuestas recientes y añade métricas ligeras de latencia y fallos; nada se conserva en disco. (#5233)
- **La previsualización de adjuntos en el borrador de exportación** utiliza el registro de renderizadores del espacio de trabajo para decidir qué se puede previsualizar, inspecciona las filas ZIP visibles de una en una en memoria, revalida un archivo antes de la extracción y restaura las subidas pendientes tras una recarga del renderizador. (#5202)
- **Carpetas de presentación en el índice de adjuntos v1**: una presentación de directorio se almacena una sola vez bajo `attachment/introduction/` con sus recursos relativos, las exportaciones antiguas con ambas copias se verifican y normalizan, y el editor lista los recursos de la presentación por separado de los adjuntos de trabajo. (#5157)
- **Imágenes de presentación bajo demanda**: las imágenes Markdown se cargan mediante concesiones conscientes del viewport y las imágenes HTML llegan a través de mensajes aislados verificados, con lecturas duplicadas compartidas mediante el grupo de imágenes del renderizador. (#5175)
- **Resaltado de coincidencias de búsqueda** en la lista de literatura, la lista de la bandeja de entrada, los editores en línea y la tabla de resultados, cubriendo el texto visible del título, el resumen y las notas coincidentes explícitamente con la búsqueda actual. (#5257)
- **Zoom del PDF con teclado centrado** dirige el atajo de zoom de la plataforma a la previsualización de PDF activa a través de los contratos existentes de ventana y renderizador, preservando los atajos de escala de la interfaz en cualquier otro lugar. (#5220)
- Las referencias a paquetes `.science` en el espacio de trabajo lucen ahora un icono de ciencia dedicado, haciendo reconocibles los archivos de paquete en las superficies de archivos. (#5176)

## 🔧 Mejoras

- LaTeX en las previsualizaciones Markdown del agente se renderiza tal como se escribió en lugar de eliminarse, y los delimitadores de corchetes `\( … \)` / `\[ … \]` son compatibles junto a los delimitadores de dólar. (#5214, #5244)
- Los inicios de Codex fusionan ambas grafías de la lista de omisión de bucle local de la plataforma tras las anulaciones del proveedor, de modo que los servicios MCP locales siguen alcanzables cuando hay un proxy activo en Windows; los inicios directos explícitos aún descartan proxies obsoletos. (#5258)
- Las superficies flotantes de botones divididos y los estados activos se unifican, los controles compactos de alerta se alinean con su primera línea, y los botones de icono centrados ya no saltan al activarse. (#5247, #5246, #5263)

## 🐛 Correcciones de errores

- **Los argumentos opcionales de herramientas sobreviven al modo estricto de Responses.** Las herramientas de función cuyo esquema declara propiedades opcionales de nivel superior se envían con `strict: false`, de modo que una herramienta de estilo plan que acepta contenido o una decisión ya no falla en la normalización del esquema a mitad de sesión. (#5224)
- **Las sesiones Responses de varios turnos dejan de fallar con HTTP 400.** El texto del asistente ahora se reproduce como bloques `output_text` correctos en lugar de `input_text`, de modo que los endpoints que validan roles aceptan solicitudes de seguimiento que incluyen una respuesta anterior. (#5225)
- **Continuar un turno interrumpido sobrevive a escrituras lentas.** La preparación del prompt y el vaciado final de recuperación disponen ahora de hasta 90 segundos cada uno en sesiones largas —el plazo anterior de 15 segundos se agotaba antes de que el proveedor recibiera nada—, mientras que los guardados anteriores y la reversión conservan su temporización original. (#5231)
- **Los reemplazos del diario de Windows reintentan bloqueos transitorios.** Un renombrado bloqueado por un lector sin permiso de eliminación (`EPERM`, `EACCES`, `EBUSY`) reintenta con retroceso acotado bajo el bloqueo del escritor original; el propio anexo nunca se repite. (#5223)
- **Los registros de kernel obsoletos de Windows ya no bloquean las instalaciones de paquetes.** Un registro de proceso sobrante de un entorno compartido —incluido uno que sobrevive a un reinicio cuando el identificador de arranque se repite— se vuelve a comprobar y se borra solo después de verificar su salida; la evidencia activa, ilegible o incierta mantiene bloqueadas las escrituras con un motivo concreto en lugar de reintentos silenciosos. (#5256)
- **Los números de artículo BibTeX conservan su valor exacto.** Los ceros iniciales (`01234`) y los prefijos alfabéticos (`e077310`, `S01234`) se preservan al importar, se asignan al campo de páginas de la referencia y sobreviven a las citas de Vancouver y a las exportaciones BibTeX y RIS. (#5274)

## 🙏 Agradecimientos

Gracias a todos los que contribuyeron a v1.4.8 —informando de incidencias, abriendo pull requests y ayudando a clasificar las versiones—.

- @Windy9796 por la lectura en voz alta de respuestas de IA (#5192), la caché de voz de respuestas y las métricas (#5233), y el audio de respuestas en streaming para Bailian y Volcengine (#5250).
- @roxi3906 por las previsualizaciones de adjuntos exportados (#5202), las carpetas de presentación en el índice de adjuntos v1 (#5157), las imágenes de presentación bajo demanda (#5175), y el icono de ciencia para las referencias a paquetes (#5176).
- @nasus2002 por el resaltado de coincidencias de búsqueda en literatura (#5257), el zoom del PDF con teclado centrado (#5220), y la preservación de números de artículo BibTeX (#5274).
- @robinbg por preservar los argumentos opcionales de herramientas en las solicitudes de Responses (#5224), reproducir el texto del asistente como bloques de salida (#5225), ventanas de escritura más largas para turnos interrumpidos (#5231), y los reintentos de reemplazo del diario de Windows (#5223).
- @guch96 por recuperar los registros de kernel obsoletos de Windows antes de las escrituras de paquetes (#5256).
- @cyj1116 por LaTeX en las previsualizaciones Markdown del agente (#5214) y la compatibilidad con delimitadores de corchetes (#5244).
- Gracias a todos los que informaron de incidencias de voz, paquetes, literatura, PDF y sesiones en [Discord](https://discord.gg/zxQAYjReRv), [X](https://x.com/aipoch_ai) y [Discussions](https://github.com/aipoch/open-science/discussions).
