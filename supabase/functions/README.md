# Funciones del servidor (Supabase Edge Functions)

Copia versionada del código que se ejecuta en Supabase. No contiene claves: se leen de los secretos del proyecto.

- `llm/`: personaje, pistas y evaluación. `prompts.ts` se genera desde `index.html` con `python3 tools/gen_prompts.py supabase/functions/llm/prompts.ts`; no se edita a mano.
