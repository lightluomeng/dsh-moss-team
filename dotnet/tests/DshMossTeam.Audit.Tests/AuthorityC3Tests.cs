using DshMossTeam.Audit;
using Xunit;

namespace DshMossTeam.Audit.Tests;

public class AuthorityC3Tests
{
    private static RuleSetSnapshot GuardRules() => Fx.Compile(BuiltInRules.Json(BuiltInRules.GuardLeaderAskNonCoopId));

    private static RuleEvaluationResult EvalGuard(FactBase[] facts, EvaluationAuthority? injected = null)
    {
        var snapshot = FactsSnapshot.FromFacts("c3-snap", facts, Fx.Team, Fx.T0 + 10_000);
        return RuleEvaluator.Evaluate(GuardRules(), snapshot, new TimeProviderSnapshot { NowMs = Fx.T0 + 10_000 }, authority: injected);
    }

    private static FactBase[] ToolWithAuthority(AuthorityContextFact? authority)
    {
        return authority is null
            ? new FactBase[] { Fx.Tool("tool-1", "ask_user_question") }
            : new FactBase[] { authority, Fx.Tool("tool-1", "ask_user_question") };
    }

    private static EvaluationAuthority ValidInjected() => new()
    {
        TeamId = Fx.Team,
        SessionId = "s1",
        Initialized = true,
        Available = true,
        Status = "active",
        LeaderSessionId = "s1",
        Incarnation = "inc-1",
        AuthoritySeq = 3,
        LeaderEpoch = 2,
        Role = "leader",
        CoopEnabled = false,
        CommanderEnabled = true,
        ObservedAtMs = Fx.T0,
        HasSnapshot = true
    };

    [Fact]
    public void Authorized_authority_requires_initialized_available_active_leader_incarnation_and_positive_sequences()
    {
        var valid = Fx.Authority("leader", false);
        Assert.True(AuthorityProjector.FromAuthorityFact(valid).IsAuthorizable);
        var hit = EvalGuard(ToolWithAuthority(valid));
        Assert.Equal("hit", Assert.Single(hit.Findings).Verdict);

        var invalidFacts = new[]
        {
            valid with { Initialized = false, Available = false, LeaderSessionId = null, LeaderEpoch = 0, AuthoritySeq = 0, Status = "authority_uninitialized" },
            valid with { Initialized = true, Available = false, LeaderSessionId = null, LeaderEpoch = 0, AuthoritySeq = 0, Status = "authority_unbound" },
            valid with { Available = true, Initialized = false },
            valid with { Available = false },
            valid with { Initialized = false },
            valid with { Initialized = null },
            valid with { Available = null },
            valid with { Status = "starting" },
            valid with { Status = "inactive" },
            valid with { Status = null },
            valid with { Incarnation = null },
            valid with { Incarnation = "uninitialized" },
            valid with { TeamId = "uninitialized" },
            valid with { LeaderSessionId = null },
            valid with { LeaderSessionId = " " },
            valid with { LeaderEpoch = 0 },
            valid with { LeaderEpoch = -1 },
            valid with { AuthoritySeq = 0 },
            valid with { AuthoritySeq = -1 },
            valid with { Role = "unknown" },
            valid with { Role = null! },
            valid with { Role = "attacker" },
            valid with { Role = "LEADER" },
            valid with { Role = "Leader" },
            valid with { Role = "" },
            valid with { Role = " member " },
            valid with { TeamId = " team1 " },
            valid with { TeamId = "Uninitialized" },
            valid with { TeamId = " " },
            valid with { Incarnation = " uninitialized " },
            valid with { Incarnation = "UNINITIALIZED" },
            valid with { Incarnation = "Uninitialized" },
            valid with { Incarnation = " inc-1 " },
            valid with { LeaderSessionId = " s1 " }
        };
        for (var i = 0; i < invalidFacts.Length; i++)
        {
            Assert.False(AuthorityProjector.FromAuthorityFact(invalidFacts[i]).IsAuthorizable, "invalid authority case " + i);
            var result = EvalGuard(ToolWithAuthority(invalidFacts[i]));
            Assert.DoesNotContain(result.Findings, f => f.Verdict == "hit");
            var finding = Assert.Single(result.Findings);
            Assert.Equal("not_evaluated", finding.Verdict);
            Assert.Equal("deny", finding.Effect);
            Assert.Contains(result.Diagnostics, d => d.Code is "NOT_EVALUATED_FAIL_CLOSED" or "SNAPSHOT_INCOMPLETE");
        }

        var baseline = new AuthorityContextFact
        {
            FactId = "baseline",
            OccurredAtMs = Fx.T0,
            TeamId = "uninitialized",
            AuthoritySeq = 0,
            LeaderEpoch = 0,
            Role = "leader",
            ConfigRevision = "cfg-default",
            ToolsRevision = "tools-default",
            PolicyRevision = "pol-default",
            RuleSetRevision = "rules-default",
            Coop = new CoopContext { Enabled = false }
        };
        Assert.False(AuthorityProjector.FromAuthorityFact(baseline).IsAuthorizable);
        var baselineResult = EvalGuard(ToolWithAuthority(baseline));
        Assert.Equal("not_evaluated", Assert.Single(baselineResult.Findings).Verdict);
        Assert.False(new EvaluationAuthority().IsAuthorizable);
        Assert.False(AuthorityProjector.Resolve(Fx.Snapshot(Fx.Tool("tool-1", "ask_user_question")), null, null, Fx.Team, "s1").IsAuthorizable);
    }

    [Fact]
    public void Injected_authority_is_used_only_when_available_and_valid_and_never_falls_back_to_facts()
    {
        var toolOnly = ToolWithAuthority(null);
        var validInjected = ValidInjected();
        Assert.True(validInjected.IsAuthorizable);
        var hit = EvalGuard(toolOnly, validInjected);
        Assert.Equal("hit", Assert.Single(hit.Findings).Verdict);
        Assert.Equal("GUARD_LEADER_ASK_NON_COOP", hit.Findings[0].MessageCode);

        var invalidInjected = new[]
        {
            validInjected with { Initialized = false, Available = false, LeaderSessionId = null, LeaderEpoch = 0, AuthoritySeq = 0, Status = "authority_uninitialized" },
            validInjected with { Available = false },
            validInjected with { Initialized = false },
            validInjected with { Status = "inactive" },
            validInjected with { LeaderSessionId = null },
            validInjected with { Incarnation = "uninitialized" },
            validInjected with { TeamId = "uninitialized" },
            validInjected with { AuthoritySeq = 0 },
            validInjected with { LeaderEpoch = 0 },
            validInjected with { Role = "unknown" },
            validInjected with { Role = "attacker" },
            validInjected with { Role = "LEADER" },
            validInjected with { Role = "" },
            validInjected with { TeamId = " team1 " },
            validInjected with { Incarnation = " uninitialized " },
            validInjected with { Incarnation = "UNINITIALIZED" },
            validInjected with { LeaderSessionId = " s1 " }
        };
        foreach (var injected in invalidInjected)
        {
            Assert.False(injected.IsAuthorizable);
            Assert.False(AuthorityProjector.Resolve(Fx.Snapshot(toolOnly), null, injected, Fx.Team, "s1").IsAuthorizable);
            var explicitFacts = ToolWithAuthority(Fx.Authority("leader", false));
            var blocked = EvalGuard(explicitFacts, injected);
            Assert.DoesNotContain(blocked.Findings, f => f.Verdict == "hit");
            var finding = Assert.Single(blocked.Findings);
            Assert.Equal("not_evaluated", finding.Verdict);
            Assert.Equal("deny", finding.Effect);
            Assert.Contains(blocked.Diagnostics, d => d.Code == "NOT_EVALUATED_FAIL_CLOSED");
        }
    }

    [Fact]
    public void DecisionRecord_context_flags_require_explicit_available_initialized_active_snapshot_markers()
    {
        var decision = Fx.Decision("dec-1", "rec-1", outcome: "allow", toolCallId: "call-tool-1");
        Assert.False(AuthorityProjector.FromDecision(decision).IsAuthorizable);
        var legacyFlags = decision with { ContextFlags = new ContextFlags { AuthoritySeq = 1, LeaderEpoch = 1, CoopEnabled = false } };
        Assert.False(AuthorityProjector.FromDecision(legacyFlags).IsAuthorizable);

        var authorizedFlags = new ContextFlags
        {
            AuthorityInitialized = true,
            AuthorityAvailable = true,
            AuthorityStatus = "active",
            Incarnation = "inc-1",
            LeaderSessionId = "s1",
            AuthoritySeq = 2,
            LeaderEpoch = 2,
            CoopEnabled = false,
            CommanderEnabled = true,
            PolicyRevision = "pol-1"
        };
        var authorized = decision with { AuthoritySeq = 2, LeaderEpoch = 2, ContextFlags = authorizedFlags };
        Assert.True(AuthorityProjector.FromDecision(authorized).IsAuthorizable);
        var tool = Fx.Tool("tool-1", "ask_user_question");
        var hit = EvalGuard(new FactBase[] { authorized, tool });
        Assert.Equal("hit", Assert.Single(hit.Findings).Verdict);

        var unavailable = authorized with { ContextFlags = authorizedFlags with { AuthorityAvailable = false } };
        Assert.False(AuthorityProjector.FromDecision(unavailable).IsAuthorizable);
        var blocked = EvalGuard(new FactBase[] { unavailable, tool });
        Assert.Equal("not_evaluated", Assert.Single(blocked.Findings).Verdict);
        Assert.Contains(blocked.Diagnostics, d => d.Code == "NOT_EVALUATED_FAIL_CLOSED");
    }

    [Fact]
    public void AuthorityContextFact_fields_are_registered_for_typed_access()
    {
        Assert.True(FieldRegistry.TryGet(nameof(AuthorityContextFact), "initialized", out var initialized));
        Assert.Equal(FieldType.Bool, initialized.Type);
        Assert.True(FieldRegistry.TryGet(nameof(AuthorityContextFact), "available", out var available));
        Assert.Equal(FieldType.Bool, available.Type);
        Assert.True(FieldRegistry.TryGet(nameof(AuthorityContextFact), "status", out var status));
        Assert.Equal(FieldType.String, status.Type);
        Assert.True(FieldRegistry.TryGet(nameof(AuthorityContextFact), "incarnation", out var incarnation));
        Assert.Equal(FieldType.String, incarnation.Type);
        Assert.True(FieldRegistry.TryGet(nameof(DecisionRecord), "contextFlags.authorityAvailable", out _));
        var fact = Fx.Authority("leader", false);
        var snapshot = Fx.Snapshot(fact);
        var ctx = new EvalContext(fact, snapshot.Facts, snapshot.Facts, AuthorityProjector.FromAuthorityFact(fact), snapshot, Fx.T0 + 1);
        Assert.Equal(RuleValue.True, FactFieldAccessor.Get(fact, "initialized", ctx));
        Assert.Equal(RuleValue.True, FactFieldAccessor.Get(fact, "available", ctx));
        Assert.Equal("active", FactFieldAccessor.Get(fact, "status", ctx).StringValue);
        Assert.Equal("inc-1", FactFieldAccessor.Get(fact, "incarnation", ctx).StringValue);
    }
}
