## ✨ Aspectos destacados

- **Vídeos de investigación que puede ver en 3D.** Una rama de conversación completada ahora puede convertirse en un vídeo de escena 3D narrado, y una nueva habilidad de creación prepara los recursos de la exposición para que las salidas propias de una sesión puedan colocarse en la escena. (#4790, #4802)
- **Vídeos de investigación desde el navegador.** La aplicación web local puede generar y exportar vídeos de sesión, y un navegador emparejado los reproduce en un visor aislado que mantiene el contenido del vídeo separado de su sesión en vivo. (#4799, #4800, #4680)
- **Un taller para todo lo que produjo una sesión.** Una nueva pestaña en el espacio de trabajo de la sesión enumera los artefactos de esa sesión —archivos, figuras, tablas y exportaciones—, agrupados por el turno que los produjo, con vista de cuadrícula o de lista y una acción para descargarlos todos. (#4801)
- **Tareas rápidas que puede ver antes de ejecutarlas.** Las tareas rápidas de investigación ahora llevan plantillas de prompt: pase el cursor por encima para previsualizar el prompt completo, rellene los marcadores de posición y edite la redacción antes de enviarlo. (#4824)
- **Vea qué hacen sus Notebooks y deténgalos.** Los recursos locales de Notebook se agrupan por proyecto y sesión, ofrecen controles de abrir sesión y detener, y una sesión que se cerró se puede reanudar con un clic. (#4752, #4808)
- **Más espacio para ejecutar a la vez.** El agente integrado necesita ahora aproximadamente la mitad de memoria para el mismo trabajo —dos sesiones abiertas pasaron de unos 212 MiB a 112 MiB en Windows— y cada ejecución delegada adicional, de unos 600 MiB a unos 72 MiB. (#4838)
- **Resúmenes bibliográficos que puede explorar.** Un resumen ahora viene acompañado de un mapa mental junto al texto: los temas propios del artículo agrupados en cinco categorías de investigación, cada una con la cita que la respalda y de qué parte del artículo procede, y todo el mapa se exporta como un SVG autónomo. (#4840)

## ⚠️ Alcance y seguridad

- **Exportar un vídeo de investigación desde el navegador descarga un componente de renderizado la primera vez.** Generar un vídeo en la aplicación web local necesita un componente de navegador sin interfaz de unos 100 MB, que se descarga de internet la primera vez que usted exporta y después se guarda en caché en su equipo. La descarga no transporta su sesión, pero la primera vez necesita una conexión operativa; planifíquelo antes de exportar en una red restringida. (#4799)
- **La reproducción en el navegador emparejado se ejecuta en un documento aislado.** Un vídeo abierto en un navegador emparejado se entrega a una página aislada que no puede abrir conexiones de red, abrir otros marcos, enviar formularios ni incrustarse en otra página. Por eso la reproducción permanece sin conexión, y los bytes del vídeo se transfieren a ese documento en lugar de cargarse desde un host de terceros. (#4800)
- **Detener los recursos de Notebook termina el trabajo que sigue en ejecución.** El control de detener termina los recursos visibles de la sesión seleccionada: primero pide a los recursos que se liberen, reintenta una vez si el resultado es parcial y después fuerza el cierre de los árboles de procesos originales que quedan y verifica que han desaparecido. Los elementos que no se pudieron detener se informan con el motivo en lugar de descartarse en silencio. (#4752)
- **Las actualizaciones dentro de la aplicación en macOS preparan una copia verificada antes de instalarla.** La actualización se reconstruye y se verifica en una caché de ámbito de instalación antes de sustituir la aplicación instalada, de modo que una preparación fallida deja intacta la aplicación instalada. Necesita espacio libre adicional en disco mientras se ejecuta, y la copia preparada permanece en caché hasta que una actualización posterior la sustituya. (#4793)
- **Las sesiones de CodeBuddy ahora se ejecutan por separado.** Para que la aprobación de una herramienta llegue siempre a la sesión que la pidió, cada sesión de CodeBuddy obtiene su propio entorno de ejecución en lugar de compartirlo. El coste es la memoria residente: dos sesiones de CodeBuddy abiertas mantienen unos 790 MiB residentes en Windows. (#4837)

## 🚀 Nuevas funciones

- Una rama de conversación completada puede renderizarse como un **vídeo de escena 3D**: el agente planifica las escenas, la exposición se ensambla y el resultado se narra y se puede reproducir, con botones de navegación entre escenas mientras se reproduce una operación. (#4790, #4765)
- Una **nueva habilidad de creación** prepara los recursos de la exposición 3D, de modo que las figuras y los modelos que una sesión ya produjo se puedan colocar en una escena. (#4802)
- Los vídeos 3D requieren primero una **escena apta para el vídeo**, por lo que la aplicación espera hasta que la escena se pueda renderizar de verdad en lugar de producir un vídeo vacío. (#4815)
- La **aplicación web local** ahora puede generar y exportar vídeos de investigación, incluido un reproductor autónomo que puede compartirse por separado. (#4799)
- La generación y la reproducción de vídeos de investigación están disponibles en las **superficies web**, y un navegador emparejado puede generar y reproducir un vídeo sin tomar el control de la vista de sesión de la aplicación de escritorio. (#4680, #4800)
- El espacio de trabajo de la sesión incorpora una **pestaña de artefactos**: todo lo que produjo una sesión, agrupado por turno, mostrado en una cuadrícula o en una lista, con una sola acción para descargar el conjunto completo. (#4801)
- Las tareas rápidas de investigación usan ahora **plantillas de prompt**: pase el cursor por encima para previsualizar el prompt, rellene los marcadores de posición y ajuste la redacción antes de enviarlo. (#4824)
- Los **recursos locales de Notebook** se agrupan por proyecto y sesión en la vista de equipo local, conservan los detalles de su kernel y los totales de la sesión y ofrecen controles de abrir sesión y detener, con una única acción de detención confirmada que cubre los recursos visibles de una sesión. (#4752)
- Una **sesión de Notebook que se cerró** se puede reanudar con un solo clic, y un rechazo de memoria ahora se devuelve a la llamada original de Notebook para que usted y el agente lean el mismo historial de ejecución. (#4808, #4752)
- Con una organización de Lab conectada, se muestra la **facturación por puntos**: la escala de puntos, la cartera de la organización, la cuota por miembro y el saldo efectivo, junto con el multiplicador de precio de cada modelo, y los modelos que su agente actual no puede controlar siguen visibles con el motivo indicado. (#4750)
- Las capacidades del modelo **Magpie** ahora se leen del catálogo en lugar de asumirse, por lo que la ventana de contexto, el tamaño máximo de salida, el esfuerzo de razonamiento y la compatibilidad con la entrada de imagen coinciden con lo que el modelo ofrece realmente. (#4805)
- El catálogo de modelos de imagen incluye **MiniMax H3 Image Highspeed** en los catálogos regionales. (#4820)
- El resumen bibliográfico gana un **mapa mental** junto a su texto: los temas específicos del artículo se agrupan en cinco categorías de investigación, al elegir uno se muestra el detalle del tema con su cita textual y su ubicación en la fuente, y el mapa se puede ampliar y exportar como un SVG autónomo que incluye el resumen completo. Cambiar entre el texto y el mapa reutiliza el mismo resumen y no le pide nada extra al modelo. (#4840)

## 🔧 Mejoras

- Los historiales largos de Notebook se cargan bajo demanda y el análisis de dependencias es más rápido, de modo que una sesión con mucha actividad se abre sin esperar a que se dibuje cada ejecución. (#4749)
- Los prefijos de prompt repetidos se guardan en caché en las rutas de Claude que lo admiten, lo que reduce el coste de entrada al continuar una conversación larga. (#4810, #4817)
- El agente integrado consume una memoria notablemente menor en cada sesión en ejecución, de modo que pueden mantenerse abiertas más sesiones a la vez. (#4816)
- Las actualizaciones dentro de la aplicación en macOS reconstruyen y verifican la nueva aplicación antes de instalarla, de modo que una preparación fallida deja intacta la aplicación instalada. (#4793)
- El flujo de actualización espera a que termine la preparación del arranque en frío de Windows antes de informar de que la actualización está lista. (#4809)
- Las sesiones de un proyecto con mucha actividad arrancan más rápido y se recuperan por sí solas de los fallos transitorios de metadatos. (#4798)
- El prompt de programación por turno ya no repite las indicaciones que el agente ya tiene, lo que acorta cada ejecución programada. (#4804)
- Las ejecuciones delegadas que se resuelven a la misma configuración ahora **comparten un mismo entorno de ejecución**, de modo que cada ejecución adicional cuesta unos 72 MiB en lugar de unos 600 MiB. Las ejecuciones que usan un especialista distinto conservan su propio entorno de ejecución, y uno compartido se vuelve a cerrar tras unos minutos de inactividad. (#4838)

## 🐛 Correcciones de errores

- La traducción de PDF ahora se escribe de nuevo en el documento en orden de lectura, conservando las tablas, las figuras y los bloques de código donde corresponden, y una pasada fallida se puede reintentar sin volver a llamar al modelo. (#4836)
- La superposición de búsqueda se libera cuando su ventana se cierra y, en Windows, ahora se sitúa por debajo de la barra de título con el campo de búsqueda alineado. (#4835, #4806)
- Las actualizaciones dentro de la aplicación en Windows delegan el bloqueo de archivos en el instalador, de modo que una actualización ya no falla mientras la aplicación todavía mantiene un archivo abierto. (#4741)
- Un icono de procedencia ahora se explica al pasar el cursor por encima cuando la evidencia de ejecución que hay detrás es incompleta. (#4803)
- La vista previa del origen y la cobertura de regresión de Windows se restauran tras reorganizar el lector de PDF. (#4796)
- Dos sesiones de CodeBuddy abiertas en la misma carpeta podían quedar bloqueadas: una llamada de herramienta en la más antigua esperaba una aprobación que nunca llegaba, y retenía la sesión siguiente. Ahora cada sesión de CodeBuddy se ejecuta por separado, de modo que la aprobación siempre llega a la sesión que la pidió mientras la otra sesión sigue trabajando. (#4837)
- Las ejecuciones delegadas configuradas mediante una instalación local de OpenCode podían fallar antes de que el prompt llegara siquiera al modelo, porque la ejecución delegada buscaba un registro de sesión que nunca tuvo. Las ejecuciones delegadas ya no leen los registros de la sesión principal, de modo que el prompt se entrega y la ejecución responde. (#4843)

## 🙏 Agradecimientos

- Gracias a todos los que reportan problemas con los vídeos de investigación, Notebook y la traducción de PDF en [Discord](https://discord.gg/zxQAYjReRv), [X](https://x.com/aipoch_ai) y [Discussions](https://github.com/aipoch/open-science/discussions).
- Gracias a [@BobbyLin7](https://github.com/BobbyLin7) por el taller de artefactos por sesión ([#4801](https://github.com/aipoch/open-science/pull/4801)).
- Gracias a [@roxi3906](https://github.com/roxi3906) por el historial de ejecuciones de Notebook virtualizado y el análisis de dependencias más rápido ([#4749](https://github.com/aipoch/open-science/pull/4749)).
- Gracias a [@cyj1116](https://github.com/cyj1116) por las plantillas de prompt de las tareas rápidas, la ayuda al pasar el cursor por la procedencia y la superposición de búsqueda de Windows ([#4824](https://github.com/aipoch/open-science/pull/4824), [#4803](https://github.com/aipoch/open-science/pull/4803), [#4806](https://github.com/aipoch/open-science/pull/4806)).
- Gracias a [@wen2zhou](https://github.com/wen2zhou) por la agrupación de recursos de Notebook y los controles de detención, y por el prompt de programación por turno más ligero ([#4752](https://github.com/aipoch/open-science/pull/4752), [#4804](https://github.com/aipoch/open-science/pull/4804)).
- Gracias a [@liguohhh](https://github.com/liguohhh) por la sincronización de capacidades del modelo Magpie y las consultas de metadatos de OpenCode ([#4805](https://github.com/aipoch/open-science/pull/4805), [#4798](https://github.com/aipoch/open-science/pull/4798)).
- Gracias a [@ShuangChenyue](https://github.com/ShuangChenyue) por la visualización de la facturación por puntos de Lab y el enrutamiento de modelos consciente del agente ([#4750](https://github.com/aipoch/open-science/pull/4750)).
- Gracias a [@guch96](https://github.com/guch96) por la reanudación de una sesión de Notebook con un clic ([#4808](https://github.com/aipoch/open-science/pull/4808)).
- Gracias a [@justemu](https://github.com/justemu) por la generación y la reproducción de vídeos de investigación en las superficies web ([#4680](https://github.com/aipoch/open-science/pull/4680)).
- Gracias a [@kvlshah](https://github.com/kvlshah) por la caché de prompts en los destinos de mensajes de Anthropic ([#4810](https://github.com/aipoch/open-science/pull/4810)).
- Gracias a [@octo-patch](https://github.com/octo-patch) por añadir MiniMax H3 Image Highspeed a los catálogos regionales de imágenes ([#4820](https://github.com/aipoch/open-science/pull/4820)).
- Gracias a [@aloneangel45](https://github.com/aloneangel45) por la navegación entre escenas en el reproductor de operaciones ([#4765](https://github.com/aipoch/open-science/pull/4765)).
- Gracias a [@Windy9796](https://github.com/Windy9796) por la reescritura de la traducción de PDF que conserva el orden de lectura ([#4836](https://github.com/aipoch/open-science/pull/4836)).
- Gracias a [@daanveer-tech](https://github.com/daanveer-tech) por la documentación de configuración inicial renovada ([#4797](https://github.com/aipoch/open-science/pull/4797)).
- Gracias a [@nasus2002](https://github.com/nasus2002) por el mapa mental del resumen bibliográfico basado en el texto original ([#4840](https://github.com/aipoch/open-science/pull/4840)).
