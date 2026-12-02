#include <stddef.h>

typedef int (*StageCallback)(int, int);
typedef StageCallback (*PipelineHandler)(StageCallback, int);

void unrelated(void);

// Documentation that belongs to render_pipeline.
void render_pipeline(
    int (*stage)(StageCallback, int),
    int flags
);

void run(void) {
    render_pipeline(NULL, 0);
}
