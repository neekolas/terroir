variable "teams" {
  type = map(object({
    groups     = optional(set(string), [])
    projects   = optional(map(string), {})
    workspaces = optional(map(string), {})
  }))
  default = {}
  validation {
    condition = alltrue([for t in values(var.teams) :
      alltrue([for p in keys(t.projects) : contains(keys(var.projects), p)])
      && alltrue([for w in keys(t.workspaces) : contains(keys(var.workspaces), w)])
    ])
    error_message = "Only declared tenant projects and workspaces may receive team grants."
  }
}

resource "tfe_team" "team" {
  for_each                      = var.teams
  organization                  = var.organization
  name                          = each.key
  allow_member_token_management = false
}

resource "tfe_team_project_access" "project" {
  for_each = merge([for name, t in var.teams : {
    for project, access in t.projects : "${name}/${project}" => { team = name, project = project, access = access }
  }]...)
  team_id    = tfe_team.team[each.value.team].id
  project_id = tfe_project.project[each.value.project].id
  access     = each.value.access
}

resource "tfe_team_access" "workspace" {
  for_each = merge([for name, t in var.teams : {
    for workspace, access in t.workspaces : "${name}/${workspace}" => { team = name, workspace = workspace, access = access }
  }]...)
  team_id      = tfe_team.team[each.value.team].id
  workspace_id = tfe_workspace.tenant[each.value.workspace].id
  access       = each.value.access
}

resource "restapi_object" "groups" {
  for_each          = { for name, t in var.teams : name => t if length(t.groups) > 0 }
  path              = "/api/v1/admin/team-bindings"
  object_id         = tfe_team.team[each.key].id
  create_path       = "/api/v1/admin/team-bindings/${tfe_team.team[each.key].id}"
  ignore_changes_to = ["id"]
  data              = jsonencode({ groups = sort(each.value.groups) })
}
