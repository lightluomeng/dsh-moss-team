using System.Collections.Generic;

namespace DshMossTeam.Audit;

public static class DomainEventSchemaTable
{
    public static readonly IReadOnlyDictionary<string, string> Schemas = new Dictionary<string, string>
    {
        ["attachment.completed"] = """{"required":["attachmentId","taskId","size","sha256","mime","tagIds"],"additionalProperties":false,"properties":{"attachmentId":{"type":"string"},"taskId":{"type":"string"},"size":{"type":"integer","minimum":0,"unit":"bytes"},"sha256":{"type":"string"},"mime":{"type":"string"},"tags":{"type":"array","maxItems":8,"items":{"type":"object","required":["tagId","label"],"properties":{"tagId":{"type":"string"},"label":{"type":"string","maxLength":32}},"additionalProperties":false}},"tagIds":{"type":"array","maxItems":8,"items":{"type":"string"}}}}""",
        ["attachment.tags.changed"] = """{"required":["attachmentId","tagIds","version"],"additionalProperties":false,"properties":{"attachmentId":{"type":"string"},"taskId":{"type":"string"},"tagIds":{"type":"array","maxItems":8,"items":{"type":"string"}},"version":{"type":"integer","minimum":1}}}""",
        ["task.accepted"] = """{"required":["taskId","accepted","reviewed"],"additionalProperties":false,"properties":{"taskId":{"type":"string"},"accepted":{"type":"boolean"},"aliasedTo":{"type":["string","null"],"enum":["submit",null]},"reviewed":{"type":"boolean"},"acceptId":{"type":["string","null"]},"outcome":{"type":["string","null"]}}}""",
        ["task.archived"] = """{"required":["rootId","archivedCount","reason"],"additionalProperties":false,"properties":{"rootId":{"type":"string"},"archivedCount":{"type":"integer","minimum":1},"reason":{"type":"string"},"days":{"type":"integer","minimum":0}}}""",
        ["task.blocked"] = """{"required":["taskId","status","blockedBy","waitFor"],"additionalProperties":false,"properties":{"taskId":{"type":"string"},"status":{"const":"todo"},"blockedBy":{"enum":["leader","member","user"]},"waitFor":{"type":"array","items":{"enum":["leader","member","user"]}},"blockReason":{"type":"string"},"preTask":{"type":"array","items":{"type":"string"}}}}""",
        ["task.comment.added"] = """{"required":["taskId","commentId","textLength"],"additionalProperties":false,"properties":{"taskId":{"type":"string"},"commentId":{"type":"string"},"textLength":{"type":"integer","minimum":0,"unit":"code-points"},"textSha256":{"type":"string"}}}""",
        ["task.created"] = """{"required":["taskId","kind","status","weight"],"additionalProperties":false,"properties":{"taskId":{"type":"string"},"parentId":{"type":["string","null"]},"kind":{"enum":["scenario","module","analysis","impl","report"]},"status":{"enum":["todo","inprocess","completed"]},"weight":{"type":"integer","minimum":1,"maximum":5},"title":{"type":"string"},"by":{"type":"string"}}}""",
        ["task.field.changed"] = """{"required":["taskId","field","changedAtMs"],"additionalProperties":false,"properties":{"taskId":{"type":"string"},"field":{"enum":["title","brief","detail","outcome","status","agent","kind","weight","refs","reason","delayedUntil","mailbox","stage","flow"]},"changedAtMs":{"type":"integer","unit":"ms"},"valuePreview":{"type":["string","number","boolean","null"]},"by":{"type":"string"}}}""",
        ["task.removed"] = """{"required":["taskId","removed"],"additionalProperties":false,"properties":{"taskId":{"type":"string"},"removed":{"const":true},"reason":{"type":"string"}}}""",
        ["task.reopened"] = """{"required":["taskId","fromStage","toStage","status","reason"],"additionalProperties":false,"properties":{"taskId":{"type":"string"},"fromStage":{"type":["string","null"]},"toStage":{"type":["string","null"]},"status":{"const":"todo"},"reason":{"type":"string"}}}""",
        ["task.submitted"] = """{"required":["taskId","status","stage"],"additionalProperties":false,"properties":{"taskId":{"type":"string"},"status":{"type":"string"},"stage":{"type":"string"},"flow":{"type":"string"},"reviewed":{"type":["string","null"]},"outcome":{"type":["string","null"]}}}""",
        ["task.unblocked"] = """{"required":["taskId","status","unblockedBy","reason"],"additionalProperties":false,"properties":{"taskId":{"type":"string"},"status":{"enum":["todo","inprocess","completed"]},"unblockedBy":{"type":"string"},"reason":{"type":"string"}}}""",
    };
}
