## ✨ Highlights

- **Una configuración inicial renovada.** Las nuevas instalaciones se abren con una animación de bienvenida centrada, y luego le guían para conectar un proveedor, realizar una configuración avanzada opcional y llegar a una confirmación única de que todo está listo para explorar. (#4354)
- **Encuentre sesiones más rápido en proyectos largos.** La barra lateral de sesiones gana las opciones de contraer/expandir todo, ordenación por última actualización o por título numérico, y búsqueda por título que coincide con fuentes importadas y sus continuaciones de forma independiente. (#4787)
- **Un lector de PDF más rápido y capaz.** Busque el texto que seleccionó con Cmd/Ctrl+F —incluidas las frases que se parten entre líneas—, con páginas densas que se renderizan más rápido y figuras más gestión de modelos disponibles ahora en el acceso web remoto. (#4738, #4751, #4740, #4769)
- **Los destinos de modelos guardados pueden compartirse con Notebooks.** Guardar un proveedor personalizado validado con una URL base HTTP remota concede tanto al agente como al código de Notebook acceso a ese destino, con una advertencia sobre texto sin cifrar y revocación explícita. (#4473)

## ⚠️ Alcance y seguridad

- **Los proveedores personalizados con URL base HTTP remotas ahora pueden extenderse al código de Notebook.** Guardar un proveedor personalizado validado cuya URL base sea HTTP remota concede al transporte de modelos del agente y al código de Notebook acceso a ese protocolo, host y puerto —y el formulario de conexión advierte que las credenciales y el tráfico de modelos viajan sin cifrar. Probar un candidato concede acceso solo para esa comprobación; eliminar un proveedor o cambiar su URL mantiene el destino antiguo como una entrada ordinaria que puede eliminar explícitamente en **Agent & Notebook network**. Prefiera puntos finales HTTPS y revise los destinos guardados antes de encaminar trabajo sensible a través de ellos. Consulte [receptores de datos](https://github.com/aipoch/open-science/blob/v1.4.0/docs/security.md#data-recipients). (#4473)

## 🚀 New Features

- La incorporación inicial se reconstruye en torno a una animación de bienvenida, la conexión de un proveedor con rutas de autenticación viables, una configuración avanzada opcional para la ubicación de datos, el agente y Notebook, y una única confirmación de que todo está listo —con comportamiento de omisión protegido y textos localizados para todos los idiomas admitidos. (#4354)
- La barra lateral de sesiones añade **contraer/expandir todo**, **opciones de vista** con orden por última actualización (más reciente primero) o por título numérico consciente del idioma, y **búsqueda por título**; las fuentes importadas preceden a sus continuaciones, y los grupos visibles determinan los nueve primeros atajos de sesión. (#4787)
- La función Buscar del lector de PDF puede partir de su **selección actual**: seleccione una palabra o una frase de una sola línea y pulse Cmd/Ctrl+F para buscarla en el PDF original, el PDF traducido o la barra lateral de traducción, reutilizando el resaltado de coincidencias existente y el comportamiento de avance con Enter. (#4738)
- La búsqueda en PDF ahora **encuentra frases que se parten entre líneas**, de modo que los términos cortados por saltos de línea en la fuente siguen coincidiendo. (#4751)
- Las sesiones web remotas obtienen la **extracción de figuras y tablas y la gestión de modelos** del lector de PDF —extracción, cancelación, selección de idioma OCR y limpieza de caché— a través de los mismos controles de escritorio, con cancelación acotada a la sesión solicitante. (#4769)
- Guardar un proveedor personalizado con una URL base HTTP remota puede **compartir ese destino con el código de Notebook** tanto en modo de red estricto como relajado, junto al transporte de modelos del agente. (#4473)

## 🔧 Improvements

- Las páginas de PDF densas se renderizan más rápido, mejorando el desplazamiento y el zoom en artículos con muchas figuras. (#4740)
- Los paquetes de sesión se transfieren con menos E/S, y las importaciones de escritorio son más sencillas. (#4773)
- Las escrituras del diario de sesiones añaden los ID de entidades de forma incremental, reduciendo el coste de escritura en sesiones largas. (#4630)
- Las imágenes estáticas grandes se redimensionan antes de enviarse, manteniendo los adjuntos dentro de los límites del modelo sin preparación manual. (#4747)

## 🐛 Bug Fixes

- Los modelos de Anthropic descubiertos vuelven a informar sus ventanas de contexto. (#4763)
- Fiabilidad de Notebook: los kernels se recuperan mientras la limpieza anterior aún está pendiente, y las ejecuciones de revisión conservan su contexto de ejecución con los rechazos de traza registrados. (#4734, #4746)
- Los planes de sesión prefieren las decisiones explícitas sobre el estado de aprobación heredado, de modo que los planes reanudados reflejan sus elecciones reales. (#4782)
- Codex libera los hilos inactivos antes de la transferencia del escritor ACP, evitando transiciones de escritor bloqueadas. (#4730)
- Las cargas desde el navegador remoto usan fragmentos más pequeños, haciendo las transferencias más fiables en conexiones limitadas. (#4776)
- Linux: los fallos de sondeo de Secret Service se diagnostican con detalles accionables, y la política de memoria de Notebook conserva las rutas literales de membresía de cgroup. (#4728, #4788)
- Windows: las notificaciones de actualización ya no quedan ocultas bajo la barra de título. (#4723)
- Las solicitudes de artefactos de la CLI respetan los tiempos de espera configurados. (#4722)
- Configuración restaura el botón de actualización animado, y la narración del vídeo de investigación ya no hace parpadear una consola de trabajo. (#4732, #4742)

## 🙏 Agradecimientos

- Gracias a todos los que reportan problemas de incorporación, del lector de PDF y de Notebook en [Discord](https://discord.gg/zxQAYjReRv), [X](https://x.com/aipoch_ai) y [Discussions](https://github.com/aipoch/open-science/discussions).
- Gracias a [@roxi3906](https://github.com/roxi3906) por la configuración inicial renovada y el uso compartido de destinos de modelos con Notebook ([#4354](https://github.com/aipoch/open-science/pull/4354), [#4473](https://github.com/aipoch/open-science/pull/4473)).
- Gracias a [@nasus2002](https://github.com/nasus2002) por la búsqueda en PDF basada en la selección y la coincidencia de frases entre líneas ([#4738](https://github.com/aipoch/open-science/pull/4738), [#4751](https://github.com/aipoch/open-science/pull/4751)).
- Gracias a [@Windy9796](https://github.com/Windy9796) por el renderizado más rápido de PDF densos ([#4740](https://github.com/aipoch/open-science/pull/4740)).
- Gracias a [@fengdwx](https://github.com/fengdwx) por las escrituras incrementales del diario de sesiones ([#4630](https://github.com/aipoch/open-science/pull/4630)).
- Gracias a [@cyj1116](https://github.com/cyj1116) por la corrección de las notificaciones de actualización en Windows y los tiempos de espera configurables de la CLI ([#4723](https://github.com/aipoch/open-science/pull/4723), [#4722](https://github.com/aipoch/open-science/pull/4722)).
- Gracias a [@wen2zhou](https://github.com/wen2zhou) por la recuperación de kernels de Notebook durante la limpieza pendiente ([#4734](https://github.com/aipoch/open-science/pull/4734)).
- Gracias a [@daanveer-tech](https://github.com/daanveer-tech) por la documentación de benchmarks del README ([#4753](https://github.com/aipoch/open-science/pull/4753)).
